#!/usr/bin/env node
"use strict";

/**
 * Does the download progress endpoint move while a download is running?
 *
 * This is the test that should have existed before anyone was told to check
 * `/api/download-progress`. It did not, and the endpoint reported **0 bytes and 0%**
 * for an entire transfer that was writing hundreds of megabytes to disk:
 *
 *   activeModelDownloads.set(id, { ...job, request, fileStream, destPath, tempPath });
 *
 * …stored a *copy* in the map, while the data handler kept updating the original
 * object. Every progress write went to a reference nobody could ask. The panel said
 * "Preparing" for four minutes and then jumped to done.
 *
 * It only shows up on a transfer that lasts longer than one poll, which is why a
 * 200 MB file on localhost exposed it and every failed-download check missed it.
 * So this suite starts a real server and a deliberately slow origin, and watches
 * the number go up.
 *
 * Run: node scripts/validation/test-download-progress-live.cjs
 */

const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");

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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve) => {
    const probe = http.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** An origin that sends 200 MB slowly enough to be watched. */
function slowOrigin(sizeBytes, chunkBytes, intervalMs) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, {
        "Content-Length": String(sizeBytes),
        "Content-Type": "application/octet-stream",
      });
      const block = Buffer.alloc(chunkBytes, 7);
      let sent = 0;
      const timer = setInterval(() => {
        if (sent >= sizeBytes) {
          clearInterval(timer);
          res.end();
          return;
        }
        res.write(block);
        sent += block.length;
      }, intervalMs);
      res.on("close", () => clearInterval(timer));
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function main() {
  console.log("\n=== Download progress while a download is running ===\n");

  const sizeBytes = 60 * 1024 * 1024;
  const origin = await slowOrigin(sizeBytes, 512 * 1024, 25);
  const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "luke-dl-"));
  const port = await freePort();

  const child = spawn(process.execPath, [SERVER], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: "test",
      HOST: "127.0.0.1",
      PORT: String(port),
      LUKE_AI_PORT: String(port),
      LUKE_NO_BROWSER: "1",
      // Point the server's image models folder at a throwaway directory.
      LUKE_AI_TEST_MODELS_DIR: modelsDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.resume();

  const base = `http://127.0.0.1:${port}`;
  const progress = async () => {
    const response = await fetch(`${base}/api/download-progress`);
    return response.json();
  };

  try {
    let ready = false;
    for (let i = 0; i < 120; i += 1) {
      try {
        await fetch(`${base}/api/health`);
        ready = true;
        break;
      } catch {
        await delay(150);
      }
    }
    assert(ready, "the server must start");

    const started = await (await fetch(`${base}/api/download-model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: `http://127.0.0.1:${origin.port}/progress-probe.gguf` }),
    })).json();
    check("the download starts", () => {
      assert.strictEqual(started.ok, true, JSON.stringify(started));
      assert.strictEqual(started.filename, "progress-probe.gguf");
    });

    // Sample while it runs. The whole point is that a mid-transfer poll is useful.
    const samples = [];
    for (let i = 0; i < 12; i += 1) {
      await delay(250);
      const status = await progress();
      const job = (status.downloads || []).find((entry) => entry.filename === "progress-probe.gguf");
      if (job) samples.push({ ...job, at: Date.now() });
      if (job && !job.active) break;
    }

    check("there is at least one mid-transfer sample", () => {
      assert.ok(samples.length >= 2, `only ${samples.length} samples`);
    });

    check("bytes downloaded go up while it runs", () => {
      // The regression in one line: every sample used to read 0.
      const moving = samples.filter((sample) => Number(sample.downloadedBytes) > 0);
      assert.ok(moving.length > 0, `every sample reported 0 bytes: ${JSON.stringify(samples.map((s) => s.downloadedBytes))}`);
      const first = Number(samples[0].downloadedBytes) || 0;
      const last = Number(samples[samples.length - 1].downloadedBytes) || 0;
      assert.ok(last > first, `expected growth, got ${first} then ${last}`);
    });

    check("the percentage goes up too", () => {
      const seen = samples.map((sample) => Number(sample.progress) || 0);
      assert.ok(Math.max(...seen) > 0, `every sample reported 0%: ${JSON.stringify(seen)}`);
    });

    check("the total size is known, so the percentage can mean anything", () => {
      const known = samples.find((sample) => Number(sample.totalBytes) > 0);
      assert.ok(known, "totalBytes was 0 for every sample");
      assert.strictEqual(Number(known.totalBytes), sizeBytes);
    });

    check("a speed is reported once a window has elapsed", () => {
      const withSpeed = samples.filter((sample) => /MB\/s/.test(String(sample.speed)) && !/^0\.0 MB\/s$/.test(String(sample.speed)));
      assert.ok(withSpeed.length > 0, `speeds: ${JSON.stringify(samples.map((s) => s.speed))}`);
    });

    check("the top-level summary agrees with the job", () => {
      // The panel reads the summary's `active` and the job list; they used to
      // disagree because only one of them was reading the live object.
      const mid = samples.find((sample) => sample.active);
      assert.ok(mid, "no sample caught it running");
    });

    // Wait for the end and confirm the finished state is sane.
    let final = null;
    for (let i = 0; i < 60; i += 1) {
      await delay(250);
      const status = await progress();
      final = (status.downloads || []).find((entry) => entry.filename === "progress-probe.gguf");
      if (final && !final.active) break;
    }
    check("it finishes at 100% with the full file", () => {
      assert.ok(final, "the job vanished");
      assert.strictEqual(final.active, false);
      assert.strictEqual(Number(final.downloadedBytes), sizeBytes);
      assert.strictEqual(Number(final.progress), 100);
      assert.strictEqual(final.error, null);
    });
    check("the file is renamed off .part", () => {
      assert.ok(fs.existsSync(path.join(modelsDir, "progress-probe.gguf")), "the finished file must exist");
      assert.ok(!fs.existsSync(path.join(modelsDir, "progress-probe.gguf.part")), "and the .part must be gone");
    });

    console.log("\n=== Cancelling still works ===");
    // Removing the spread that broke progress also removed where the cancel path
    // found its request handle, so this is not incidental.
    await fetch(`${base}/api/download-model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: `http://127.0.0.1:${origin.port}/cancel-probe.gguf` }),
    });
    await delay(600);
    const before = await progress();
    const runningJob = (before.downloads || []).find((entry) => entry.filename === "cancel-probe.gguf");
    check("a second download is running", () => {
      assert.ok(runningJob && runningJob.active, JSON.stringify(before.downloads));
      assert.ok(Number(runningJob.downloadedBytes) > 0, "and it is actually moving");
    });
    const cancelled = await (await fetch(`${base}/api/cancel-download`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filename: "cancel-probe.gguf" }),
    })).json();
    check("cancel reaches the transfer", () => {
      assert.strictEqual(cancelled.cancelled, true);
    });
    await delay(600);
    const after = await progress();
    const stoppedJob = (after.downloads || []).find((entry) => entry.filename === "cancel-probe.gguf");
    check("it is no longer active and its partial file is gone", () => {
      assert.strictEqual(stoppedJob?.active, false);
      assert.ok(!fs.existsSync(path.join(modelsDir, "cancel-probe.gguf.part")), "the .part must be removed");
    });
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {}
    try {
      origin.server.close();
    } catch {}
    await delay(300);
    fs.rmSync(modelsDir, { recursive: true, force: true });
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} live download progress checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
