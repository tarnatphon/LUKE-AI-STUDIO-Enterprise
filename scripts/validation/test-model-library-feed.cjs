#!/usr/bin/env node
"use strict";

/**
 * The AI Library refreshes from a feed — and only offers what this app can open.
 *
 * Every category was a hand-written array in ModelManager.jsx. That list is stale
 * the day it is written: the image entries were all SD 1.5 and SDXL, two
 * architectures behind, and nothing ever refreshed them. The answer is a feed, not
 * a newer hardcoded list, which would decay the same way.
 *
 * A feed on its own would make things worse, though, and that is what most of this
 * suite is about. The pinned engine and this app cannot start a multi-file model:
 * `startBackend` passes `--model` only, while Z-Image, Qwen-Image and FLUX need
 * `--diffusion-model` plus a separate VAE and text encoder. A feed that simply
 * lists "latest text-to-image models" would put those at the top and turn "my
 * models are old" into "I downloaded 6 GB that will not open". So the rules here
 * are: recommend only what loads, never invent a URL, and never let an offline
 * machine look like an empty library.
 *
 * Run: node scripts/validation/test-model-library-feed.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..", "..");
const MODULE = path.join(root, "app", "frontend", "src", "lib", "model-library-feed.mjs");
const MANAGER = path.join(root, "app", "frontend", "src", "components", "ModelManager.jsx");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");
const API = path.join(root, "app", "frontend", "src", "services", "api.js");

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

/** A repo record shaped like the Hugging Face tree endpoint's answer. */
function repo(id, files, extra = {}) {
  return { id, downloads: 12000, likes: 340, pipeline_tag: "text-to-image", files, ...extra };
}

async function main() {
  const m = await import(pathToFileURL(MODULE).href);

  console.log("=== 1. Only checkpoints this app can actually start ===");
  check("a single-file SDXL safetensors is accepted", () => {
    assert.strictEqual(m.isLoadableImageModel("sdxl/juggernautXL_v9.safetensors"), true);
  });
  check("a .ckpt is accepted", () => {
    assert.strictEqual(m.isLoadableImageModel("model.ckpt"), true);
  });
  check("Z-Image is refused — it needs --diffusion-model", () => {
    // The most tempting download on the list, and the one that cannot open.
    assert.strictEqual(m.isLoadableImageModel("z_image_turbo.safetensors"), false);
  });
  check("Qwen-Image is refused", () => {
    assert.strictEqual(m.isLoadableImageModel("qwen_image_2.1.safetensors"), false);
  });
  check("FLUX is refused", () => {
    assert.strictEqual(m.isLoadableImageModel("flux2-klein-4b.safetensors"), false);
  });
  check("a diffusion-only .gguf is refused", () => {
    assert.strictEqual(m.isLoadableImageModel("stable-diffusion-xl-base-1.0-Q4_0.gguf"), false);
  });
  check("the rule names the same architectures the loader refuses", () => {
    // getModelLoadIssue() in serve.cjs refuses these at load time; the feed must
    // not recommend what the loader will reject.
    const server = fs.readFileSync(SERVER, "utf8");
    for (const arch of m.MULTI_FILE_ARCHITECTURES) {
      assert.ok(
        server.toLowerCase().includes(arch),
        `${arch} must also be refused by getModelLoadIssue, or the two rules will disagree`
      );
    }
  });

  console.log("\n=== 2. Choosing the file inside a repo ===");
  check("the weights win over README, config and tokenizer", () => {
    const file = m.pickModelFile([
      { path: "README.md", size: 9000 },
      { path: ".gitattributes", size: 400 },
      { path: "config.json", size: 1200 },
      { path: "tokenizer/vocab.json", size: 800 },
      { path: "model.safetensors", size: 6_600_000_000 },
    ], "image");
    assert.strictEqual(file.path, "model.safetensors");
  });
  check("a zero-byte pointer file is not a model", () => {
    assert.strictEqual(m.pickModelFile([{ path: "model.safetensors", size: 0 }], "image"), null);
  });
  check("split shards load nothing on their own", () => {
    const file = m.pickModelFile([
      { path: "unet/diffusion_pytorch_model-00001-of-00002.safetensors", size: 5_000_000_000 },
      { path: "unet/diffusion_pytorch_model-00002-of-00002.safetensors", size: 4_000_000_000 },
      { path: "model.safetensors", size: 2_000_000_000 },
    ], "image");
    assert.strictEqual(file.path, "model.safetensors", "a whole file beats shards");
  });
  check("text repos take .gguf", () => {
    const file = m.pickModelFile([
      { path: "README.md", size: 5000 },
      { path: "qwen2.5-coder-7b-instruct-q4_k_m.gguf", size: 4_700_000_000 },
    ], "text");
    assert.strictEqual(file.path, "qwen2.5-coder-7b-instruct-q4_k_m.gguf");
  });
  check("an image repo with no loadable file yields nothing", () => {
    assert.strictEqual(
      m.pickModelFile([{ path: "unet/diffusion_pytorch_model.safetensors", size: 1 }], "image"),
      null
    );
  });

  console.log("\n=== 3. Entries ===");
  check("a loadable record becomes a downloadable entry", () => {
    const entry = m.entryFromRecord(
      repo("stabilityai/sdxl-realistic", [{ path: "sdxl_real.safetensors", size: 6_600_000_000 }]),
      "image"
    );
    assert.ok(entry);
    assert.strictEqual(entry.url, "https://huggingface.co/stabilityai/sdxl-realistic/resolve/main/sdxl_real.safetensors");
    assert.strictEqual(entry.filename, "sdxl_real.safetensors");
    assert.strictEqual(entry.approxSize, "6.1 GB");
  });
  check("the URL is built from the record, never invented", () => {
    // A record whose only files are unloadable must produce no entry at all — not
    // an entry with a guessed path that 404s on the user's machine.
    assert.strictEqual(m.entryFromRecord(repo("x/z-image-turbo", [{ path: "z_image_turbo.safetensors", size: 6e9 }]), "image"), null);
    assert.strictEqual(m.entryFromRecord({ id: "no-slash", files: [] }, "image"), null);
  });
  check("subfolders are encoded into the URL", () => {
    const entry = m.entryFromRecord(repo("a/b", [{ path: "model folder/w.safetensors", size: 2e9 }]), "image");
    assert.strictEqual(entry.url, "https://huggingface.co/a/b/resolve/main/model%20folder/w.safetensors");
  });
  check("the tier it claims is derived from the file size", () => {
    const small = m.entryFromRecord(repo("a/small", [{ path: "s.safetensors", size: 2e9 }]), "image");
    const big = m.entryFromRecord(repo("b/big", [{ path: "b.safetensors", size: 20e9 }]), "image");
    assert.deepStrictEqual(small.recommendedTiers, ["Low", "Mid", "High"]);
    assert.deepStrictEqual(big.recommendedTiers, ["High"], "a 20 GB model cannot run on a 16 GB machine");
  });
  check("provenance is recorded so live and bundled entries are told apart", () => {
    const entry = m.entryFromRecord(repo("a/b", [{ path: "w.safetensors", size: 2e9 }]), "image");
    assert.strictEqual(entry.source, "huggingface-live");
    assert.strictEqual(entry.repoId, "a/b");
  });
  check("the note carries the evidence it was chosen on", () => {
    const entry = m.entryFromRecord(repo("a/b", [{ path: "w.safetensors", size: 2e9 }], { downloads: 900000, likes: 4200 }), "image");
    assert.match(entry.notes, /900,000 downloads/);
    assert.match(entry.notes, /4,200 likes/);
  });

  console.log("\n=== 4. Whole feed ===");
  check("unloadable repos are dropped, loadable ones kept", () => {
    const groups = m.buildLibraryFromFeed([
      repo("x/z-image-turbo", [{ path: "z_image_turbo.safetensors", size: 6e9 }]),
      repo("y/sdxl-good", [{ path: "good.safetensors", size: 6.6e9 }]),
      repo("z/flux-2", [{ path: "flux2.safetensors", size: 8e9 }]),
    ], "image");
    assert.strictEqual(groups.length, 1);
    assert.deepStrictEqual(groups[0].items.map((i) => i.repoId), ["y/sdxl-good"]);
  });
  check("the group says it is live", () => {
    const groups = m.buildLibraryFromFeed([repo("y/good", [{ path: "g.safetensors", size: 2e9 }])], "image");
    assert.strictEqual(groups[0].live, true);
    assert.strictEqual(groups[0].group, "Latest from Hugging Face");
  });
  check("an all-unloadable feed yields no group at all", () => {
    // The UI then keeps the bundled list rather than showing an empty section.
    const groups = m.buildLibraryFromFeed([
      repo("x/z-image", [{ path: "z_image_bf16.safetensors", size: 6e9 }]),
      repo("y/qwen", [{ path: "qwen_image.safetensors", size: 7e9 }]),
    ], "image");
    assert.deepStrictEqual(groups, []);
  });
  check("the same file from two repos is listed once", () => {
    const groups = m.buildLibraryFromFeed([
      repo("a/one", [{ path: "model.safetensors", size: 2e9 }]),
      repo("b/two", [{ path: "model.safetensors", size: 2e9 }]),
    ], "image");
    assert.strictEqual(groups[0].items.length, 1);
  });
  check("the limit is respected", () => {
    const many = Array.from({ length: 30 }, (_, i) => repo(`a/m${i}`, [{ path: `m${i}.safetensors`, size: 2e9 }]));
    assert.strictEqual(m.buildLibraryFromFeed(many, "image", { limit: 5 })[0].items.length, 5);
  });
  check("a malformed feed does not throw", () => {
    assert.deepStrictEqual(m.buildLibraryFromFeed(null, "image"), []);
    assert.deepStrictEqual(m.buildLibraryFromFeed([null, {}, 42], "image"), []);
  });

  console.log("\n=== 5. Wired into every category, not just image ===");
  const manager = fs.readFileSync(MANAGER, "utf8");
  check("image, text, speech and tts all consult the feed", () => {
    for (const category of ["image", "text", "speech", "tts"]) {
      assert.ok(
        new RegExp(`libraryFeed\\.${category}`).test(manager),
        `${category} must use the live library`
      );
    }
  });
  check("it refreshes when the tab changes", () => {
    assert.match(manager, /setLibraryFeed\(\(prev\) => \(\{ \.\.\.prev, \[category\]: groups \}\)\)/);
    assert.match(manager, /\}, \[activeModelType\]\);/);
  });
  check("a failed refresh is reported, not hidden", () => {
    // Setting state nobody renders is the same as not setting it.
    assert.match(manager, /setLibraryFeedNote\(result\.error \|\| ""\)/);
    assert.match(manager, /Live model list unavailable/);
  });
  check("the bundled list survives a failed refresh", () => {
    assert.match(manager, /\.\.\.MODEL_LIBRARY/);
    assert.match(manager, /\.\.\.TTS_MODEL_LIBRARY/);
  });
  check("the client never throws on an offline machine", () => {
    const api = fs.readFileSync(API, "utf8");
    const at = api.indexOf("export async function getModelLibraryFeed");
    const fn = api.slice(at, at + 1200);
    assert.match(fn, /catch \(error\)/);
    assert.match(fn, /ok: false/);
    assert.doesNotMatch(fn, /throw error/, "the caller falls back to the bundled list");
  });

  console.log("\n=== 6. Server endpoint ===");
  const server = fs.readFileSync(SERVER, "utf8");
  check("it exists and is cached", () => {
    assert.match(server, /\/api\/model-library\/feed/);
    assert.match(server, /LIBRARY_FEED_TTL_MS/);
  });
  check("an unknown category is a 400 that says what is allowed", () => {
    const at = server.indexOf("/api/model-library/feed");
    const fn = server.slice(at, at + 1400);
    assert.match(fn, /Unknown model category/);
    assert.match(fn, /image, text, speech or tts/);
  });
  check("a network failure answers 200 with ok:false, not a 500", () => {
    const at = server.indexOf("/api/model-library/feed");
    const fn = server.slice(at, at + 1600);
    assert.match(fn, /ok: false/);
    assert.match(fn, /Could not reach Hugging Face/);
  });
  check("one unreadable repo does not empty the category", () => {
    const at = server.indexOf("async function fetchLibraryFeed");
    const fn = server.slice(at, at + 1800);
    assert.match(fn, /catch \(_\) \{/, "each repo fetch is guarded");
  });

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} model library feed checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
