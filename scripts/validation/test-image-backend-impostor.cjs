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

const root = path.resolve(__dirname, "..", "..");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");
const GENERATOR = path.join(root, "app", "frontend", "src", "components", "Generator.jsx");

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
  await check("it probes an sdapi route, not /v1/models", () => {
    const probe = server.slice(server.indexOf("function pingBackendReady"), server.indexOf("function pingBackendReady") + 900);
    assert.match(probe, /\/sdapi\/v1\//, "the probe must name a route only the real backend serves");
    assert.doesNotMatch(probe, /\/v1\/models/, "/v1/models is answered by too many things to identify our backend");
  });
  await check("only a 2xx counts as ready", () => {
    const probe = server.slice(server.indexOf("function pingBackendReady"), server.indexOf("function pingBackendReady") + 900);
    assert.match(probe, /statusCode >= 200 && res\.statusCode < 300/);
    assert.doesNotMatch(probe, /statusCode < 500/, "any-status-below-500 is the bug that let an impostor through");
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
  // The hint is driven for real, through Vite's SSR build, rather than by
  // grepping the source: a source assertion passed while the 405 branch was
  // disabled, which is exactly the kind of test that proves nothing.
  let hintFor = null;
  await check("the hint can be rendered for a message", async () => {
    const frontend = path.join(root, "app", "frontend");
    const { createRequire } = require("node:module");
    const { pathToFileURL } = require("node:url");
    const fromFrontend = createRequire(path.join(frontend, "package.json"));
    const vite = await import(pathToFileURL(fromFrontend.resolve("vite")).href);
    const { default: react } = await import(pathToFileURL(fromFrontend.resolve("@vitejs/plugin-react")).href);

    const cacheRoot = path.join(frontend, "node_modules", ".cache");
    fs.mkdirSync(cacheRoot, { recursive: true });
    const work = fs.mkdtempSync(path.join(cacheRoot, "hint-ssr-"));
    const entryFile = path.join(work, "entry.jsx");
    fs.writeFileSync(entryFile, [
      `export { generationHint } from ${JSON.stringify(path.join(frontend, "src", "components", "Generator.jsx"))};`,
      'export { createElement } from "react";',
      'export { renderToStaticMarkup } from "react-dom/server";',
    ].join("\n"));

    await vite.build({
      root: frontend, configFile: false, logLevel: "silent", plugins: [react()],
      build: {
        ssr: entryFile, outDir: path.join(work, "out"), emptyOutDir: true, minify: false,
        rollupOptions: { output: { format: "cjs", entryFileNames: "hint.cjs" } },
      },
      ssr: { noExternal: true }, define: { "process.env.NODE_ENV": '"production"' },
    });

    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.window = { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {}, location: { origin: "" } };
    globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, createElement: () => ({ click() {} }), body: { appendChild() {}, removeChild() {} } };

    const built = require(path.join(work, "out", "hint.cjs"));
    hintFor = (message) => {
      const node = built.generationHint(message);
      return node ? built.renderToStaticMarkup(node) : "";
    };
    fs.rmSync(work, { recursive: true, force: true });
  });

  await check("HTTP 405 is explained as the wrong server, not as a size", () => {
    const html = hintFor("Generation failed (HTTP 405): Method Not Allowed");
    assert.match(html, /not a size problem/i, "the user must be told this is not about resolution");
    assert.match(html, /405/);
    assert.match(html, /image backend/i);
    assert.match(html, /Model Manager/);
    assert.doesNotMatch(html, /512x512/, "resolution advice cannot fix a method mismatch");
  });
  await check("HTTP 501 gets the same explanation", () => {
    const html = hintFor("Generation failed (HTTP 501)");
    assert.match(html, /not a size problem/i);
  });
  await check("an out-of-memory failure still gets the size advice", () => {
    const html = hintFor("Generation failed (HTTP 500): CUDA error: out of memory");
    assert.match(html, /512x512/);
    assert.match(html, /out of memory/i);
  });
  await check("a 502/503 says the backend is not answering", () => {
    const html = hintFor("Generation failed (HTTP 502)");
    assert.match(html, /not answering/i);
    assert.match(html, /Model Manager/);
  });
  await check("an unrecognised failure gets no invented advice", () => {
    assert.strictEqual(hintFor("Something entirely new went wrong"), "");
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
