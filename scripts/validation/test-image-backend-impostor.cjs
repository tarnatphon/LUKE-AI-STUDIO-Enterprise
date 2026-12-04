#!/usr/bin/env node
"use strict";

/**
 * An HTTP 405 is not a memory problem, and the app must not call it one.
 *
 * Reported from the Mac: pressing Generate showed
 *
 *     Generation failed (HTTP 405): Method Not Allowed
 *     Hint: Try lowering the resolution in the Image Constraints settings (e.g., to 512x512).
 *
 * Both halves were wrong, and they were wrong in three separate places:
 *
 *   1. pingBackendReady() treated *any* status below 500 from /v1/models as "our
 *      image backend is up". A Python http.server answers a POST with 501; a
 *      plain file server with 405. So the app decided its backend was ready when
 *      the port was merely held by something else.
 *
 *   2. proxyImageBackendRequest() forwarded /sdapi/v1/txt2img into whatever held
 *      the port and relayed the answer. The user got that stranger's status code
 *      with no hint that a backend was missing.
 *
 *   3. The Generator printed one hint for every failure — "lower the resolution"
 *      — which cannot help with a method mismatch.
 *
 * This suite pins the fix for each, against a real impostor server on the
 * backend port: the fake answers POST with 405 exactly as a file server does.
 *
 * Run: node scripts/validation/test-image-backend-impostor.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..", "..");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");
const GENERATOR = path.join(root, "app", "frontend", "src", "components", "Generator.jsx");
const HINT = path.join(root, "app", "frontend", "src", "lib", "generation-hint.mjs");

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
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
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Something that is not our image backend, holding the backend port. */
function startImpostor(port) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "text/plain" });
        res.end("Method Not Allowed");
        return;
      }
      if (req.url.includes("/sdapi/")) {
        // A real backend answers this; an impostor does not.
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end('{"detail":"Not Found"}');
        return;
      }
      res.writeHead(404);
      res.end("nope");
    });
    server.listen(port, "127.0.0.1", () => resolve({ server, seen }));
  });
}

async function waitForPort(port, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
      socket.setTimeout(500, () => { socket.destroy(); resolve(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function post(port, urlPath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: urlPath, method: "POST", headers: { "Content-Type": "application/json" } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    req.end(JSON.stringify(body || {}));
  });
}

async function main() {
  const server = fs.readFileSync(SERVER, "utf8");
  const generator = fs.readFileSync(GENERATOR, "utf8");

  console.log("=== 1. The readiness probe asks for the route it needs ===");
  /**
   * The routes the pinned backend really serves, taken from its own source rather
   * than from memory: leejet/stable-diffusion.cpp master-721-8caa3f9,
   * examples/server/routes_sdapi.cpp, every `svr.Get`/`svr.Post` registration.
   * master-685-19bdfe2 answers the same GET set. If the backend is re-tagged,
   * read the new file and update this list — the point is that it is not guessed.
   */
  const PINNED_BACKEND_GET_ROUTES = new Set([
    "/",
    "/v1/models",
    "/sdapi/v1/loras",
    "/sdapi/v1/upscalers",
    "/sdapi/v1/latent-upscale-modes",
    "/sdapi/v1/samplers",
    "/sdapi/v1/schedulers",
    "/sdapi/v1/sd-models",
    "/sdapi/v1/options",
    "/sdcpp/v1/capabilities",
  ]);

  await check("every probe route is one the pinned backend actually serves", () => {
    // The probe once used /sdapi/v1/progress. It exists in A1111, not here, so
    // `ready` could never become true — and startBackendReadyPoll waits on this
    // same probe, so a model would load and the app would never notice.
    const listAt = server.indexOf("const BACKEND_READY_ROUTES");
    assert.ok(listAt > 0, "the probe must state its routes in one place");
    const list = server.slice(listAt, server.indexOf("];", listAt));
    const routes = [...list.matchAll(/"(\/[^"]*)"/g)].map((m) => m[1]);
    assert.ok(routes.length > 0, "expected at least one probe route");
    for (const route of routes) {
      assert.ok(
        PINNED_BACKEND_GET_ROUTES.has(route),
        `${route} is not a route the pinned backend serves — a probe there can never succeed`
      );
    }
  });
  await check("the probe does not rely on a single route", () => {
    const listAt = server.indexOf("const BACKEND_READY_ROUTES");
    const list = server.slice(listAt, server.indexOf("];", listAt));
    const routes = [...list.matchAll(/"(\/[^"]*)"/g)].map((m) => m[1]);
    assert.ok(routes.length >= 2, "one route is one re-tag away from stalling every model load");
  });
  await check("it does not use /v1/models, which too many things answer", () => {
    const listAt = server.indexOf("const BACKEND_READY_ROUTES");
    const list = server.slice(listAt, server.indexOf("];", listAt));
    assert.doesNotMatch(list, /\/v1\/models/, "/v1/models cannot identify our backend");
  });
  await check("only a 2xx counts as ready", () => {
    const at = server.indexOf("function backendRouteAnswers");
    assert.ok(at > 0, "the per-route check must exist");
    const fn = server.slice(at, at + 900);
    assert.match(fn, /statusCode >= 200 && res\.statusCode < 300/);
    assert.doesNotMatch(fn, /statusCode < 500/, "any-status-below-500 is the bug that let an impostor through");
  });

  console.log("\n=== 2. Health does not claim a backend that is not ours ===");
  await check("the backend port is never reported ok:true unconditionally", () => {
    assert.doesNotMatch(server, /ports\.backend\.ok = true;/, "that line asserted health for any port holder");
  });
  await check("health reports whether our backend is really serving", () => {
    assert.match(server, /ports\.backend\.serving = await pingBackendReady\(\)/);
  });
  await check("and whether one is expected at all", () => {
    assert.match(server, /ports\.backend\.expected = ports\.backend\.expectedInUse/);
  });
  await check("overall health does not depend on the on-demand backend", () => {
    assert.match(server, /ok: criticalOk,/, "a machine that has not generated yet is still healthy");
  });

  console.log("\n=== 3. The hint follows the error instead of always blaming resolution ===");
  await check("the one unconditional resolution hint is gone", () => {
    assert.doesNotMatch(
      generator,
      /Hint: Try lowering the resolution in the <strong>Image Constraints<\/strong> settings/,
      "that sentence was printed for every failure, including HTTP 405"
    );
  });
  await check("the panel uses an error-aware hint", () => {
    assert.match(generator, /\{generationHint\(errorMsg\)\}/);
  });
  // The hint is imported directly. It used to return JSX, so testing it meant
  // bundling Generator.jsx with Vite — and the suite then failed with "Cannot find
  // module 'vite'" whenever node_modules was absent instead of testing anything.
  const { generationHint } = await import(pathToFileURL(HINT).href);

  await check("HTTP 405 is explained as the wrong server, not as a size", () => {
    const hint = generationHint("Generation failed (HTTP 405): Method Not Allowed");
    assert.ok(hint, "a 405 must produce a hint");
    assert.match(hint.text, /not a size problem/i, "the user must be told this is not about resolution");
    assert.match(hint.text, /405/);
    assert.match(hint.text, /image backend/i);
    assert.match(hint.text, /Model Manager/);
    assert.doesNotMatch(hint.text, /512x512/, "resolution advice cannot fix a method mismatch");
  });
  await check("HTTP 501 gets the same explanation", () => {
    assert.match(generationHint("Generation failed (HTTP 501)").text, /not a size problem/i);
  });
  await check("an out-of-memory failure still gets the size advice", () => {
    const hint = generationHint("Generation failed (HTTP 500): CUDA error: out of memory");
    assert.match(hint.text, /512x512/);
    assert.match(hint.text, /out of memory/i);
  });
  await check("a 502/503 says the backend is not answering", () => {
    const hint = generationHint("Generation failed (HTTP 502)");
    assert.match(hint.text, /not answering/i);
    assert.match(hint.text, /Model Manager/);
  });
  await check("an unrecognised failure gets no invented advice", () => {
    assert.strictEqual(generationHint("Something entirely new went wrong"), null);
  });
  await check("the component renders the hint it is given", () => {
    assert.match(generator, /<GenerationHint hint=\{generationHint\(errorMsg\)\} \/>/);
  });
  await check("the hint module needs no bundler", () => {
    const source = fs.readFileSync(HINT, "utf8");
    assert.doesNotMatch(source, /from "react"|require\("react"\)/, "keeping it React-free is what makes it testable");
  });

  // ── 4. The real thing: an impostor on the backend port ─────────────────────
  console.log("\n=== 4. With an impostor holding the backend port ===");
  const backendPort = await freePort();
  const appPort = await freePort();
  const impostor = await startImpostor(backendPort);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "impostor-"));

  const child = spawn(process.execPath, [SERVER], {
    cwd: work,
    env: {
      ...process.env,
      PORT: String(appPort),
      BACKEND_PORT: String(backendPort),
      LUKE_NO_BROWSER: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (c) => { log += String(c); });
  child.stderr.on("data", (c) => { log += String(c); });

  try {
    const up = await waitForPort(appPort);
    assert.ok(up, `the app server did not start: ${log.slice(-500)}`);

    await check("Generate does not relay the impostor's 405", async () => {
      const res = await post(appPort, "/sdapi/v1/txt2img", { prompt: "a cat" });
      assert.notStrictEqual(res.status, 405, "the 405 came from the impostor and must not reach the user");
      assert.strictEqual(res.status, 503, `expected our own 503, got ${res.status}: ${res.body.slice(0, 200)}`);
    });
    await check("the refusal names the missing backend and what to do", async () => {
      const res = await post(appPort, "/sdapi/v1/txt2img", { prompt: "a cat" });
      const parsed = JSON.parse(res.body);
      assert.match(String(parsed.error), /No image backend is running/);
      assert.match(String(parsed.error), /Model Manager/);
      assert.strictEqual(parsed.luke.backendRunning, false);
    });
    await check("the impostor never received the generation request", () => {
      const forwarded = impostor.seen.filter((line) => line.includes("/sdapi/v1/txt2img"));
      assert.deepStrictEqual(forwarded, [], `the request was forwarded to a stranger: ${JSON.stringify(forwarded)}`);
    });
    await check("health reports the port is held but not serving our backend", async () => {
      const res = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${appPort}/api/health`, (r) => {
          const chunks = [];
          r.on("data", (c) => chunks.push(c));
          r.on("end", () => resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
        }).on("error", reject);
      });
      const health = JSON.parse(res.body);
      const backend = health.ports?.backend || {};
      assert.strictEqual(backend.inUse, true, "the port is held");
      assert.strictEqual(backend.serving, false, "but not by our backend — that is the distinction that was missing");
      // `health.ok` describes the install (portable node, the built bundle), not
      // the on-demand backend, so asserting it here would only test the sandbox.
      // What must hold is that the report does not call a port holder a backend.
      assert.notStrictEqual(backend.ok, true, "a port holder is not a serving backend");
    });
  } finally {
    child.kill("SIGKILL");
    impostor.server.close();
    fs.rmSync(work, { recursive: true, force: true });
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} image backend impostor checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
