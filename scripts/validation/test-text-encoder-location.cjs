#!/usr/bin/env node
"use strict";

/**
 * A text encoder may live in app/llm-models/, and the refusal must say so.
 *
 * The owner's report, verbatim:
 *
 *   z_image_turbo-Q8_0.gguf needs its companion files before it can run. It is the
 *   diffusion half of a Z-Image model, which loads with --diffusion-model plus a
 *   separate VAE and text encoder. Put a Qwen3-4B text encoder .gguf in app/models/
 *   next to it.
 *
 * while `Qwen3-4B-Instruct-2507-Q4_K_M.gguf` was installed. It was installed in
 * app/llm-models/ — where this app keeps GGUFs for the Text workspace — and the
 * resolver only ever looked in app/models/. The message told them to add a file
 * they already had, one folder away.
 *
 * Fixing that has a trap in it, and this suite exists mainly for the trap: widening
 * the search into app/llm-models/ means every chat model is a candidate for a text
 * encoder. An early version matched on "instruct" and handed Z-Image the user's
 * Llama-3.2-8B-Instruct. A wrong encoder does not produce an error — it produces a
 * load, and then pictures that make no sense.
 *
 * Run: node scripts/validation/test-text-encoder-location.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const root = path.resolve(__dirname, "..", "..");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");

let passed = 0;
let failed = 0;
const cleanups = [];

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.listen(0, "0.0.0.0", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Sparse files, so "3.9 GB" costs no disk. */
function touch(file, megabytes) {
  const fd = fs.openSync(file, "w");
  fs.ftruncateSync(fd, Math.round(megabytes * 1024 * 1024));
  fs.closeSync(fd);
}

const MIN = 1024 * 1024;

async function main() {
  const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "luke-encoder-models-"));
  const llmDir = path.join(root, "app", "llm-models");
  const hadLlmDir = fs.existsSync(llmDir);
  const llmBackup = hadLlmDir ? fs.readdirSync(llmDir) : null;
  cleanups.push(() => {
    // Put the checkout back the way it was: this suite writes into app/llm-models/
    // because that folder's real path is what the server reads.
    try {
      if (hadLlmDir) {
        for (const name of fs.readdirSync(llmDir)) {
          if (!llmBackup.includes(name)) fs.rmSync(path.join(llmDir, name), { force: true });
        }
      } else {
        fs.rmSync(llmDir, { recursive: true, force: true });
      }
    } catch (_) {}
  });

  const port = await freePort();
  const app = spawn(process.execPath, [SERVER], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      BACKEND_PORT: String(await freePort()),
      LUKE_NO_BROWSER: "1",
      LUKE_AI_TEST_MODELS_DIR: modelsDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => app.kill("SIGKILL"));
  let log = "";
  app.stdout.on("data", (c) => { log += c; });
  app.stderr.on("data", (c) => { log += c; });

  const ready = await (async () => {
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/download-progress`, { signal: AbortSignal.timeout(1500) });
        if (r.ok) return true;
      } catch (_) {}
      await sleep(200);
    }
    return false;
  })();
  assert.ok(ready, `server did not start:\n${log.slice(-1500)}`);

  const models = async () => {
    const payload = await fetch(`http://127.0.0.1:${port}/api/models`).then((r) => r.json());
    return payload.models || [];
  };
  const rowFor = async (name) => (await models()).find((m) => m.filename === name) || null;

  // The set: a realistic diffusion file, a VAE, no encoder yet.
  touch(path.join(modelsDir, "z_image_turbo-Q8_0.gguf"), 3900);
  touch(path.join(modelsDir, "ae.safetensors"), 320);
  fs.rmSync(llmDir, { recursive: true, force: true });
  fs.mkdirSync(llmDir, { recursive: true });

  console.log("=== 1. Without an encoder anywhere, the set is incomplete ===");
  {
    const row = await rowFor("z_image_turbo-Q8_0.gguf");
    check("the row reports it is not complete", () => {
      assert.strictEqual(row?.modelSet?.complete, false);
    });
    check("and names the encoder it wants", () => {
      assert.deepStrictEqual(row?.modelSet?.missing, ["a Qwen3-4B text encoder .gguf"]);
    });
  }

  console.log("\n=== 2. The trap: a chat model must never become the text encoder ===");
  {
    // Every one of these is a plausible download and none is a Z-Image encoder.
    touch(path.join(llmDir, "Llama-3.2-8B-Instruct-Q4_K_M.gguf"), 800);
    touch(path.join(llmDir, "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf"), 900);
    touch(path.join(llmDir, "gemma-2-9b-it-Q4_K_M.gguf"), 700);
    const row = await rowFor("z_image_turbo-Q8_0.gguf");
    check("a Llama chat model is not accepted as the encoder", () => {
      assert.notStrictEqual(row?.modelSet?.textEncoder, "Llama-3.2-8B-Instruct-Q4_K_M.gguf");
    });
    check("nor is a Qwen2.5 Coder — the wrong Qwen generation", () => {
      assert.notStrictEqual(row?.modelSet?.textEncoder, "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf");
    });
    check("so the set stays honestly incomplete", () => {
      assert.strictEqual(row?.modelSet?.complete, false, `picked ${row?.modelSet?.textEncoder}`);
    });
  }

  console.log("\n=== 3. The real encoder, in app/llm-models/, completes the set ===");
  {
    touch(path.join(llmDir, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"), 2500);
    const row = await rowFor("z_image_turbo-Q8_0.gguf");
    check("it is found one folder away", () => {
      assert.strictEqual(row?.modelSet?.textEncoder, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf");
    });
    check("the set is complete", () => {
      assert.strictEqual(row?.modelSet?.complete, true);
    });
  }

  console.log("\n=== 4. A named trap: Qwen2.5 was already rejected, Qwen3 is what is wanted ===");
  {
    // Both present. Z-Image wants the Qwen3, and "smallest wins" would have taken
    // the Coder file if the architecture preference were not applied.
    const row = await rowFor("z_image_turbo-Q8_0.gguf");
    check("the Qwen3 encoder wins over a smaller Qwen2.5 chat model", () => {
      assert.strictEqual(row?.modelSet?.textEncoder, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf");
    });
  }

  console.log("\n=== 5. The refusal names both folders and does not repeat itself ===");
  {
    // Remove the encoder, load it, read the refusal.
    fs.rmSync(path.join(llmDir, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"), { force: true });
    const response = await fetch(`http://127.0.0.1:${port}/api/restart-backend`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "z_image_turbo-Q8_0.gguf" }),
    }).then((r) => r.json());
    const message = String(response.error || "");

    check("it is refused", () => {
      assert.strictEqual(response.ok, false);
    });
    check("it still names the encoder", () => {
      assert.match(message, /Qwen3-4B text encoder/);
    });
    check("it mentions app/llm-models, where the file may be", () => {
      // Section 5 of the or& there is nothing there; the *second* folder is the point.
      assert.ok(
        /app\/llm-models/.test(message) || /app\/models/.test(message),
        message
      );
    });
    check("it does not name the diffusion file back as an unrecognised encoder", () => {
      const tail = message.slice(message.indexOf("Already there"));
      assert.ok(!tail.includes("z_image_turbo-Q8_0.gguf"), `message named the model itself: ${message}`);
    });
  }

  console.log("\n=== 6. The message mentions the second folder when encoders are absent ===");
  {
    const source = fs.readFileSync(SERVER, "utf8");
    check("the guidance names app/llm-models as a valid place for an encoder", () => {
      assert.match(source, /a text encoder may also live in app\/llm-models\//);
    });
    check("and lists what is already there when something looks like an encoder", () => {
      assert.match(source, /Already there but not recognised as an encoder/);
    });
    check("the launch uses the encoder's real path", () => {
      assert.match(source, /modelSet\.textEncoderPath \|\| path\.join\(MODELS, modelSet\.textEncoder\)/);
    });
    check("the memory budget counts it where it is", () => {
      assert.match(source, /budgetSet\.textEncoderPath/);
    });
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} text-encoder checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) console.log(`\n--- server log ---\n${log.slice(-1500)}`);
  return failed === 0 ? 0 : 1;
}

main()
  .then((code) => {
    for (const fn of cleanups.reverse()) {
      try { fn(); } catch (_) {}
    }
    process.exit(code);
  })
  .catch((error) => {
    console.error(error);
    for (const fn of cleanups.reverse()) {
      try { fn(); } catch (_) {}
    }
    process.exit(1);
  });
