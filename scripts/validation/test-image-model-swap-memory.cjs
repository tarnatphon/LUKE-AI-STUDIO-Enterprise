#!/usr/bin/env node
"use strict";

/**
 * "Not enough memory ... 11.14 GB needed but only 6.93 GB available while 7.04 GB
 * is already loaded" — for a swap from one Z-Image quant to another.
 *
 * The 7.04 GB was the Z-Image set the owner had just loaded, and it is the memory
 * the new model was going to *replace*. Two faults made that a refusal:
 *
 *   1. The budget counted the resident image model against the incoming one, so a
 *      like-for-like change of quant needed 11.14 + 7.04 GB on an 18 GB machine.
 *   2. The resource governor then chose that same model as the thing to release —
 *      biggest candidate, and the engine being replaced. releaseEngine() kills the
 *      backend; startBackend() re-decides whether to launch, sees no backend, and
 *      gives up. So the one action it took was the one action that guaranteed the
 *      load could not happen.
 *
 * Measured here against the real governor and the real budget arithmetic:
 *   shortfall 4.21 GB, MAKE_ROOM releasing "image" — the model being replaced.
 *
 * Run: node scripts/validation/test-image-model-swap-memory.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const governor = require(path.join(root, "scripts", "server", "resource-governor.cjs"));
const SERVER = fs.readFileSync(path.join(root, "scripts", "server", "serve.cjs"), "utf8");

const GB = 1024 ** 3;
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

/** The owner's numbers, as governedEngines() would report them. */
function enginesWith({ imageSizeGb = 7.04, imageResident = true, textSizeGb = 0 } = {}) {
  return [
    { id: "text", label: "Chat model", resident: textSizeGb > 0, makeRoom: true, busy: false, sizeGb: textSizeGb },
    { id: "arena", label: "Arena pool", resident: false, makeRoom: true, busy: false, sizeGb: 0 },
    { id: "image", label: "Image model z_image_turbo-Q4_K.gguf", resident: imageResident, makeRoom: true, busy: false, sizeGb: imageSizeGb },
    { id: "speech", label: "Speech model", resident: false, makeRoom: true, busy: false, sizeGb: 0 },
  ];
}

/** Run the budget section of serve.cjs for real, in a sandbox. */
function loadBudget({ imageResidentGb, imageLoadingGb = 0, textGb = 0 }) {
  const start = SERVER.indexOf("function residentModelBreakdown()");
  const end = SERVER.indexOf("function evaluateModelMemoryBudget(");
  const residentSection = SERVER.slice(start, end);
  const factory = new Function(
    "path",
    "currentSettings",
    "imageModelResidentBytes",
    "imageModelLoadingBytes",
    "llmModelLoadingBytes",
    "llmReady",
    "llmProc",
    "llmSettings",
    "textModelPoolInstance",
    "estimateModelBytes",
    "LLM_MODELS",
    `${residentSection}
     return { residentModelBreakdown, residentHeavyModelBytes };`
  );
  return factory(
    path,
    { model: "z_image_turbo-Q8_0.gguf" },
    imageResidentGb * GB,
    imageLoadingGb * GB,
    0,
    textGb > 0,
    textGb > 0 ? {} : null,
    { model: textGb > 0 ? "Qwen3-4B-Instruct-2507-Q4_K_M.gguf" : "" },
    null,
    () => textGb * GB,
    path.join(root, "app", "llm-models")
  );
}

console.log("=== 1. The resident image model is the model being replaced ===");
{
  const mod = loadBudget({ imageResidentGb: 7.04 });
  const parts = mod.residentModelBreakdown();
  check("7.04 GB is one resident image model", () => {
    assert.strictEqual(parts.length, 1);
    assert.strictEqual(parts[0].kind, "image");
    assert.strictEqual(Number(parts[0].bytes / GB).toFixed(2), "7.04");
  });
  check("and it is the whole of the resident figure", () => {
    assert.strictEqual(Number(mod.residentHeavyModelBytes() / GB).toFixed(2), "7.04");
  });
}

console.log("\n=== 2. The budget can exclude the engine being replaced ===");
{
  // Same arithmetic evaluateModelMemoryBudget does, with and without ignoreKinds.
  const parts = (gb) => (gb > 0 ? [{ kind: "image", bytes: gb * GB }] : []);
  const resident = (list, ignore) =>
    list.filter((p) => !ignore.includes(p.kind)).reduce((s, p) => s + p.bytes, 0);
  const list = parts(7.04);
  check("without the exclusion the 7.04 GB counts against the new model", () => {
    assert.strictEqual(Number(resident(list, []) / GB).toFixed(2), "7.04");
  });
  check("with it, the new model starts from a clean slate", () => {
    assert.strictEqual(resident(list, ["image", "image-loading"]), 0);
  });
  check("an in-flight image load is excluded the same way", () => {
    const both = [...parts(7.04), { kind: "image-loading", bytes: 2 * GB }];
    assert.strictEqual(resident(both, ["image", "image-loading"]), 0);
  });
  check("a chat model is NOT excluded — that memory really is unavailable", () => {
    const withText = [...parts(7.04), { kind: "text", bytes: 4 * GB }];
    assert.strictEqual(Number(resident(withText, ["image", "image-loading"]) / GB).toFixed(2), "4.00");
  });
}

console.log("\n=== 3. The governor no longer picks the model being replaced ===");
{
  const gap = 11.14 - 6.93;
  const before = governor.planMakeRoom({ shortfallGb: gap, engines: enginesWith() });
  check("the old plan released the incoming model's predecessor", () => {
    // This is the recorded behaviour, kept as a description rather than a warning:
    // releasing it kills the backend and the load then refuses.
    assert.strictEqual(before.code, "MAKE_ROOM");
    assert.deepStrictEqual(before.engines.map((e) => e.id), ["image"]);
  });
  const after = governor.planMakeRoom({ shortfallGb: gap, engines: enginesWith(), keepIds: ["image"] });
  check("with keepIds it releases nothing", () => {
    assert.strictEqual(after.code, "NOTHING_TO_RELEASE");
    assert.deepStrictEqual(after.engines, []);
  });
  check("and says why in words that fit the case", () => {
    assert.match(after.reason, /replaces the model that is loaded/);
    assert.doesNotMatch(after.reason, /not releasable/, "an unlucky size is not a stuck engine");
  });
}

console.log("\n=== 4. Other engines are still released when they are the ones in the way ===");
{
  const gap = 11.14 - 6.93;
  const plan = governor.planMakeRoom({
    shortfallGb: gap,
    engines: enginesWith({ textSizeGb: 5 }),
    keepIds: ["image"],
  });
  check("a loaded chat model gives up its room instead", () => {
    assert.strictEqual(plan.code, "MAKE_ROOM");
    assert.deepStrictEqual(plan.engines.map((e) => e.id), ["text"]);
  });
  check("the reason names it", () => {
    assert.match(plan.reason, /Chat model/);
  });
}

console.log("\n=== 5. serve.cjs wires both halves together ===");
{
  check("the budget accepts ignoreKinds", () => {
    assert.match(SERVER, /function evaluateModelMemoryBudget\(\{[^}]*ignoreKinds = \[\]/);
  });
  check("a load replacing an image model passes them", () => {
    assert.match(SERVER, /const replacedKinds = replacingImageModel \? \["image", "image-loading"\] : \[\];/);
  });
  check("the swap is detected from a running backend and a chosen model", () => {
    assert.match(SERVER, /const replacingImageModel = Boolean\(backendProc \|\| backendReady\) && Boolean\(currentSettings\.model\)/);
  });
  check("makeRoomForLoad takes keepIds and forwards it", () => {
    assert.match(SERVER, /async function makeRoomForLoad\(\{[^}]*keepIds = \[\]/);
    assert.match(SERVER, /keepIds: replacingImageModel \? \["image"\] : \[\]/);
  });
  check("the re-check after making room uses the same accounting", () => {
    // Two budgets make room; only the image one has an engine being replaced.
    const imageBudget = SERVER.indexOf("let imageBudget = evaluateModelMemoryBudget(");
    const at = SERVER.indexOf("if (madeRoom.released.length > 0) {", imageBudget);
    const block = SERVER.slice(at, at + 600);
    assert.match(block, /ignoreKinds: replacedKinds/);
  });
  check("the route kills the old backend before starting the new one", () => {
    // The exclusion is only safe because this is true: the replaced engine's
    // process is gone before the new model's budget is spent.
    // Anchor on the handler, not on the string in a comment or an earlier route.
    const at = SERVER.indexOf('req.url === "/api/restart-backend"');
    assert.ok(at > 0, "the restart route must exist");
    const block = SERVER.slice(at, SERVER.indexOf("/api/stop-backend", at));
    const kill = block.indexOf("await killBackend()");
    const launch = block.indexOf("await startBackend(newSettings)");
    assert.ok(kill > 0 && launch > kill, "the backend must be killed before the new one starts");
  });
}

console.log("\n=== 6. A genuinely too-big load is still refused ===");
{
  // 14 GB on an 18 GB Mac with nothing resident: the pool ceiling still applies,
  // and the exclusion must not be a way to bypass it.
  const plan = governor.planMakeRoom({ shortfallGb: 6, engines: enginesWith({ imageResident: false, imageSizeGb: 0 }) });
  check("nothing resident means nothing to release", () => {
    assert.strictEqual(plan.code, "NOTHING_TO_RELEASE");
    assert.match(plan.reason, /nothing else is loaded/);
  });
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} swap-memory checks${failed ? `, ${failed} failed` : ""}`);
if (failed > 0) process.exit(1);
