#!/usr/bin/env node
"use strict";

/**
 * A dropped download must resume, not start over — and the message must not lie.
 *
 * The owner clicked one model and got:
 *
 *   Download Failed
 *   Download interrupted before z_image_turbo-Q4_K.gguf finished.
 *   Delete and retry the model download.
 *
 * Three things were wrong. The model's own file is the *last* of the set, so the
 * companions fail first and the message named the wrong file. "Delete and retry"
 * was advice for a file that had already been deleted. And the promise underneath
 * it — that retrying helps — depended on a partial the server threw away on the
 * next request, so a retry really did start the whole 3.9 GB again.
 *
 * This suite runs a real server against a real origin that drops mid-transfer, and
 * checks that the retry continues from the byte it reached.
 *
 * Run: node scripts/validation/test-download-resume.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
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

function freePort() {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.listen(0, "0.0.0.0", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** An origin that drops the first transfer and honours Range afterwards. */
function makeOrigin(size, dropAfter) {
  const data = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4096) data[i] = (i >> 12) & 0xff;
  const seen = [];
  let dropped = false;
  const server = http.createServer((req, res) => {
    const range = /bytes=(\d+)-/.exec(req.headers.range || "");
    const start = range ? Number.parseInt(range[1], 10) : 0;
    seen.push({ range: req.headers.range || null, start });
    const body = data.subarray(start);
    const headers = { "Content-Length": String(body.length), "Accept-Ranges": "bytes" };
    if (range) {
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${size - 1}/${size}` });
    } else {
      res.writeHead(200, headers);
    }
    if (!dropped && !range) {
      dropped = true;
      res.write(body.subarray(0, dropAfter));
      setTimeout(() => res.destroy(), 250);
      return;
    }
    res.end(body);
  });
  return { server, data, seen };
}

async function waitFor(check, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(200);
  }
  return null;
}

async function main() {
  const originPort = await freePort();
  const appPort = await freePort();
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "luke-resume-"));
  const SIZE = 6 * 1024 * 1024;
  const DROP_AFTER = 2 * 1024 * 1024;

  const origin = makeOrigin(SIZE, DROP_AFTER);
  await new Promise((resolve) => origin.server.listen(originPort, "0.0.0.0", resolve));
  cleanups.push(() => origin.server.close());

  const app = spawn(process.execPath, [SERVER], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(appPort),
      BACKEND_PORT: String(await freePort()),
      LUKE_NO_BROWSER: "1",
      LUKE_AI_TEST_MODELS_DIR: fixtureDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => app.kill("SIGKILL"));
  let log = "";
  app.stdout.on("data", (chunk) => { log += chunk; });
  app.stderr.on("data", (chunk) => { log += chunk; });

  const ready = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${appPort}/api/download-progress`, {
        signal: AbortSignal.timeout(1500),
      });
      return response.ok;
    } catch {
      return false;
    }
  });
  assert.ok(ready, `server did not start:\n${log.slice(-1200)}`);

  const post = () =>
    fetch(`http://127.0.0.1:${appPort}/api/download-model`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `http://127.0.0.1:${originPort}/resume-test.gguf` }),
    }).then((r) => r.json());

  const lastJob = async () => {
    const payload = await fetch(`http://127.0.0.1:${appPort}/api/download-progress`).then((r) => r.json());
    const jobs = (payload.downloads || []).filter((job) => job.filename === "resume-test.gguf");
    return jobs[jobs.length - 1] || null;
  };

  const partialPath = path.join(fixtureDir, "resume-test.gguf.part");
  const finalPath = path.join(fixtureDir, "resume-test.gguf");

  console.log("=== 1. A dropped transfer says what happened, and keeps the bytes ===");
  await post();
  const failedJob = await waitFor(async () => {
    const job = await lastJob();
    return job && !job.active && job.error ? job : null;
  });
  check("the failure is reported", () => {
    assert.ok(failedJob, "no failed job was recorded");
  });
  check("it names the file that actually stopped", () => {
    assert.match(failedJob.error, /resume-test\.gguf/);
  });
  check("it does not tell the user to delete a file that is already gone", () => {
    assert.doesNotMatch(failedJob.error, /Delete and retry/i);
  });
  check("it says how far it got", () => {
    assert.match(failedJob.error, /2\.0 MB of 6\.0 MB/, failedJob.error);
  });
  check("it says what arrived is fine", () => {
    assert.match(failedJob.error, /Nothing is wrong with what arrived/);
  });
  check("the partial is kept for the retry", () => {
    assert.ok(fs.existsSync(partialPath), "the .part was deleted, so a retry cannot resume");
    assert.strictEqual(fs.statSync(partialPath).size, DROP_AFTER);
  });
  check("no half file is presented as installed", () => {
    assert.ok(!fs.existsSync(finalPath), "an incomplete transfer was renamed into place");
  });

  console.log("\n=== 2. The retry resumes instead of starting over ===");
  await post();
  const done = await waitFor(async () => {
    const job = await lastJob();
    return job && job.error && !job.active ? false : job && !job.active ? true : false;
  }, 30000);
  check("the retry finished", () => {
    assert.ok(done, "the resumed download did not complete");
  });
  const ranges = origin.seen.map((entry) => entry.range);
  check("the server asked for only the remainder", () => {
    assert.ok(
      ranges.some((value) => value === `bytes=${DROP_AFTER}-`),
      `no Range request for the remainder; saw ${JSON.stringify(ranges)}`
    );
  });
  check("it did not fetch the file twice over", () => {
    // 6 MB total, of which 2 MB was already on disk.
    const fetched = origin.seen.reduce((sum, entry, index) => {
      if (index === 0 && entry.start === 0) return sum + DROP_AFTER;
      return sum + (SIZE - entry.start);
    }, 0);
    assert.ok(fetched <= SIZE + DROP_AFTER, `fetched ${fetched} bytes for a ${SIZE} byte file`);
  });
  check("the final file is byte-identical to the origin", () => {
    assert.ok(fs.existsSync(finalPath), "the download never reached its final name");
    const written = fs.readFileSync(finalPath);
    assert.strictEqual(written.length, SIZE);
    assert.ok(written.equals(origin.data), "the resumed file is not the same bytes as the source");
  });
  check("the status tool would not now call it stopped", () => {
    const partials = fs.readdirSync(fixtureDir).filter((name) => name.endsWith(".part"));
    assert.deepStrictEqual(partials, [], "a .part survived a successful resume");
  });

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} resume checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) {
    console.log("\n--- server log ---");
    console.log(log.slice(-2000));
  }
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
