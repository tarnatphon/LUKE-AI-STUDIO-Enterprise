#!/usr/bin/env node
"use strict";

/**
 * A reference image lives on disk; the browser remembers only its name.
 *
 * The Generator kept every reference as a base64 data URL in localStorage. Three
 * consequences, none visible until they bite:
 *
 *   1. localStorage is ~5 MB per origin, and four phone photos fill it. The write
 *      threw, the catch logged a warning, and the user lost every reference on
 *      the next reload.
 *
 *   2. `POST /api/references/upload` had already written the file to disk under
 *      `app/outputs/references/` and returned `reference.existingPath` — and
 *      ReferenceManager kept only `asset.assetId`, throwing the path away. So the
 *      app could not get the bytes back even though it had just stored them, and
 *      kept the base64 copy as its only source of truth.
 *
 *   3. Nothing could serve them: `/api/output-file` runs path.basename() on its
 *      query, so a file inside the `references/` subfolder never survives.
 *
 * This suite pins the four parts that make the round trip work, and the honesty
 * rules around it:
 *
 *   - `toPersistedReferences` drops the inline bytes when a disk copy exists,
 *     spends the byte budget newest-first when one does not, and *names* what it
 *     had to leave out instead of silently losing it;
 *   - `referencesNeedingHydration` finds exactly the entries that must be fetched
 *     back, and never re-fetches one already attempted;
 *   - `referenceHasSource` is what the Generator counts, so a tile with no bytes
 *     cannot pass as an active reference and silently generate nothing;
 *   - `GET /api/reference-file` really serves a stored file, refuses a traversal,
 *     and 404s a missing name — checked by starting the real server.
 *
 * Run: node scripts/validation/test-reference-file-roundtrip.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..", "..");
const MODULE = path.join(root, "app", "frontend", "src", "lib", "reference-storage.mjs");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");
const GENERATOR = path.join(root, "app", "frontend", "src", "components", "Generator.jsx");
const REFERENCE_MANAGER = path.join(root, "app", "frontend", "src", "components", "ReferenceManager.jsx");
const STYLES = path.join(root, "app", "frontend", "src", "components", "Generator.css");

// 1×1 PNG.
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082",
  "hex"
);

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

async function checkAsync(name, fn) {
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

function pngDataUrl(seed = 1) {
  // Different seeds give different lengths, which is what the budget tests need.
  const pad = Buffer.alloc(seed * 40, seed);
  return `data:image/png;base64,${Buffer.concat([PNG, pad]).toString("base64")}`;
}

async function main() {
  const m = await import(pathToFileURL(MODULE).href);
  const store = fs.readFileSync(MODULE, "utf8");

  console.log("=== 1. ReferenceManager keeps the disk path the upload route returned ===");
  const refMgr = fs.readFileSync(REFERENCE_MANAGER, "utf8");
  check("it reads reference.existingPath from the upload response", () => {
    assert.match(refMgr, /existingPath:\s*\n?\s*uploaded\?\.reference/, "existingPath must come from the upload");
  });
  check("and falls back to asset.existingPath", () => {
    assert.match(refMgr, /uploaded\?\.asset\s*\n?\s*\?\.\s*existingPath/);
  });
  check("it is stored on the reference, not only read", () => {
    const at = refMgr.indexOf("referenceUrlFromAsset") >= 0 || refMgr.includes("existingPath:");
    assert.ok(at, "the field must reach the reference record");
  });

  console.log("\n=== 2. A stored file's URL is a plain name, because that is all the route takes ===");
  check("a disk path becomes the reference-file route", () => {
    const url = m.referenceFileUrl("/home/me/app/app/outputs/references/ref-abc123.png");
    assert.strictEqual(url, "/api/reference-file?filename=ref-abc123.png");
  });
  check("a URL name is extracted from its query, not its path", () => {
    assert.strictEqual(m.referenceFileName("/api/reference-file?filename=ref-x.webp"), "ref-x.webp");
    assert.strictEqual(m.referenceFileUrl("/api/reference-file?filename=ref-x.webp"), "/api/reference-file?filename=ref-x.webp");
  });
  check("a name with spaces is encoded", () => {
    assert.strictEqual(m.referenceFileUrl("/tmp/ref a b.png"), "/api/reference-file?filename=ref%20a%20b.png");
  });
  check("no path yields no URL rather than a route with an empty name", () => {
    assert.strictEqual(m.referenceFileUrl(""), "");
    assert.strictEqual(m.referenceFileUrl(null), "");
  });

  console.log("\n=== 3. Persisting: disk-backed references keep no bytes ===");
  const diskBacked = {
    id: "a",
    name: "front.png",
    createdAt: "2026-12-01T00:00:00.000Z",
    src: pngDataUrl(4),
    existingPath: "/x/app/outputs/references/ref-aaa.png",
  };
  check("the inline source is dropped", () => {
    const { items } = m.toPersistedReferences([diskBacked]);
    assert.strictEqual(items[0].src, undefined, "bytes on disk must not be copied into localStorage");
  });
  check("but its url survives, so it can be fetched back", () => {
    const { items } = m.toPersistedReferences([diskBacked]);
    assert.strictEqual(items[0].url, "/api/reference-file?filename=ref-aaa.png");
  });
  check("and it is not reported as missing, because nothing was lost", () => {
    const { items, droppedSourceIds } = m.toPersistedReferences([diskBacked]);
    assert.strictEqual(items[0].sourceMissing, undefined);
    assert.deepStrictEqual(droppedSourceIds, []);
  });
  check("the input list is not mutated", () => {
    const before = JSON.stringify(diskBacked);
    m.toPersistedReferences([diskBacked]);
    assert.strictEqual(JSON.stringify(diskBacked), before);
  });

  console.log("\n=== 4. Persisting: with no disk copy, the budget decides, newest first ===");
  const big = pngDataUrl(200); // ~10.9 KB per entry
  const noDisk = (id, createdAt) => ({ id, name: `${id}.png`, createdAt, src: big });
  check("an entry that fits keeps its bytes", () => {
    const { items, droppedSourceIds } = m.toPersistedReferences([noDisk("a", "2026-12-01")], { budgetBytes: 1e6 });
    assert.strictEqual(items[0].src, big);
    assert.deepStrictEqual(droppedSourceIds, []);
  });
  check("the newest wins when the budget runs out", () => {
    const items = [noDisk("old", "2026-01-01"), noDisk("new", "2026-12-01")];
    const result = m.toPersistedReferences(items, { budgetBytes: big.length + 10 });
    const byId = Object.fromEntries(result.items.map((i) => [i.id, i]));
    assert.strictEqual(byId.new.src, big, "the reference just added must survive the reload");
    assert.strictEqual(byId.old.src, undefined);
    assert.deepStrictEqual(result.droppedSourceIds, ["old"]);
  });
  check("an entry that loses its bytes is marked sourceMissing, not left looking usable", () => {
    const result = m.toPersistedReferences([noDisk("old", "2026-01-01")], { budgetBytes: 10 });
    assert.strictEqual(result.items[0].sourceMissing, true);
    assert.strictEqual(result.items[0].src, undefined);
  });
  check("and it is named, so the panel can say which one", () => {
    const result = m.toPersistedReferences([noDisk("old", "2026-01-01")], { budgetBytes: 10 });
    assert.deepStrictEqual(result.droppedSourceNames, ["old.png"]);
  });
  check("the sentence names the reference and what to do", () => {
    const sentence = m.describeDroppedSources(["front.png"]);
    assert.match(sentence, /1 reference could not be kept/);
    assert.match(sentence, /front\.png/);
    assert.match(sentence, /upload it again/);
  });
  check("no drops means no sentence", () => {
    assert.strictEqual(m.describeDroppedSources([]), "");
    assert.strictEqual(m.describeDroppedSources(undefined), "");
  });
  check("many drops are summarised instead of listed forever", () => {
    const sentence = m.describeDroppedSources(["a", "b", "c", "d", "e"]);
    assert.match(sentence, /5 references/);
    assert.match(sentence, /and 2 more/);
  });

  console.log("\n=== 5. What has to be fetched back ===");
  check("a disk-backed entry with no bytes needs hydration", () => {
    const pending = m.referencesNeedingHydration([{ id: "a", url: "/api/reference-file?filename=ref-a.png" }]);
    assert.deepStrictEqual(pending.map((i) => i.id), ["a"]);
  });
  check("an entry that still holds its bytes does not", () => {
    const pending = m.referencesNeedingHydration([{ id: "a", src: pngDataUrl(1) }]);
    assert.deepStrictEqual(pending, []);
  });
  check("an entry with neither a url nor an asset id does not", () => {
    const pending = m.referencesNeedingHydration([{ id: "a" }]);
    assert.deepStrictEqual(pending, []);
  });
  check("an entry already attempted is not retried", () => {
    const pending = m.referencesNeedingHydration(
      [{ id: "a", url: "/api/reference-file?filename=ref-a.png" }],
      { attempted: ["a"] }
    );
    assert.deepStrictEqual(pending, []);
  });
  check("a pre-existing record with only an assetId still counts as recoverable", () => {
    const pending = m.referencesNeedingHydration([{ id: "a", assetId: "asset-1" }]);
    assert.deepStrictEqual(pending.map((i) => i.id), ["a"]);
  });

  console.log("\n=== 6. A reference with no bytes is not an active reference ===");
  check("bytes in hand counts", () => {
    assert.strictEqual(m.referenceHasSource({ src: pngDataUrl(1) }), true);
  });
  check("a url counts", () => {
    assert.strictEqual(m.referenceHasSource({ url: "/api/reference-file?filename=ref-a.png" }), true);
  });
  check("an existingPath counts", () => {
    assert.strictEqual(m.referenceHasSource({ existingPath: "/x/references/ref-a.png" }), true);
  });
  check("sourceMissing does not", () => {
    assert.strictEqual(m.referenceHasSource({ sourceMissing: true }), false);
  });
  check("nothing at all does not", () => {
    assert.strictEqual(m.referenceHasSource({}), false);
    assert.strictEqual(m.referenceHasSource(null), false);
  });
  const generator = fs.readFileSync(GENERATOR, "utf8");
  check("the Generator filters active references through it", () => {
    assert.match(generator, /activeReferences\s*=\s*enabledReferences\.filter\(referenceHasSource\)/);
  });
  check("it keeps the missing ones aside so it can say so", () => {
    assert.match(generator, /missingReferences\s*=\s*enabledReferences\.filter\(\(item\) => !referenceHasSource\(item\)\)/);
  });
  check("the status line names how many are missing their image", () => {
    assert.match(generator, /missing its image/);
  });
  check("the panel renders the dropped-source note", () => {
    assert.match(generator, /referenceDroppedNote/);
    assert.match(generator, /\{referenceDroppedNote \? \(/);
  });
  check("the note has a class the stylesheet actually defines", () => {
    // The project has already shipped a button class that existed only in JSX.
    const styles = fs.readFileSync(STYLES, "utf8");
    assert.match(generator, /className="generator-hint generator-hint-warn"/);
    assert.match(styles, /\.generator-hint\s*\{/, ".generator-hint must be defined");
    assert.match(styles, /\.generator-hint-warn\s*\{/, ".generator-hint-warn must be defined");
  });
  check("persistence goes through the module, not JSON.stringify of raw state", () => {
    assert.match(generator, /toPersistedReferences\(referenceImages\)/);
    assert.doesNotMatch(
      generator,
      /localStorage\.setItem\(\s*"image-generator-references",\s*JSON\.stringify\(referenceImages\)\s*\)/,
      "the raw list must not be written: that is the write that overflowed the quota"
    );
  });
  check("the storage key is shared, not retyped", () => {
    assert.match(generator, /localStorage\.setItem\(REFERENCE_STORAGE_KEY,/);
    assert.match(store, /export const REFERENCE_STORAGE_KEY = "image-generator-references"/);
  });

  // ── 7. The route itself, on the real server ────────────────────────────────
  console.log("\n=== 7. GET /api/reference-file on the real server ===");

  // `serve.cjs` resolves its ROOT from its own `__dirname`, not from the working
  // directory, so the file has to exist where the server will look. `app/outputs/`
  // is gitignored and this name is unique to the run, then removed again.
  const referenceDir = path.join(root, "app", "outputs", "references");
  fs.mkdirSync(referenceDir, { recursive: true });
  const storedName = `ref-validation-${process.pid}.png`;
  const stored = path.join(referenceDir, storedName);
  fs.writeFileSync(stored, PNG);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ref-file-"));

  const child = spawn(process.execPath, [SERVER], {
    cwd: work,
    env: { ...process.env, LUKE_PORT: "0", LUKE_NO_BROWSER: "1", LUKE_PROJECT_ROOT: work },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const port = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`server did not report a port: ${buffer.slice(-400)}`)), 60000);
    const onData = (chunk) => {
      buffer += String(chunk);
      const found = buffer.match(/localhost:(\d+)|127\.0\.0\.1:(\d+)|port\s+(\d+)/i);
      if (found) {
        clearTimeout(timer);
        resolve(Number(found[1] || found[2] || found[3]));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}: ${buffer.slice(-600)}`));
    });
  });

  const get = (urlPath) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: urlPath, method: "GET" }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });

  try {
    await checkAsync("it serves the stored bytes", async () => {
      const res = await get(`/api/reference-file?filename=${storedName}`);
      assert.strictEqual(res.status, 200, `expected 200, got ${res.status}`);
      assert.ok(res.body.equals(PNG), "the bytes must be the file's own");
    });
    await checkAsync("it says the content type", async () => {
      const res = await get(`/api/reference-file?filename=${storedName}`);
      assert.strictEqual(res.headers["content-type"], "image/png");
    });
    await checkAsync("uploads are content-addressed, so it may be cached forever", async () => {
      const res = await get(`/api/reference-file?filename=${storedName}`);
      assert.match(String(res.headers["cache-control"] || ""), /immutable/);
    });
    await checkAsync("a missing name is a 404, not an empty 200", async () => {
      const res = await get("/api/reference-file?filename=ref-nope.png");
      assert.strictEqual(res.status, 404);
    });
    await checkAsync("no name at all is a 404", async () => {
      const res = await get("/api/reference-file");
      assert.strictEqual(res.status, 404);
    });
    await checkAsync("a traversal cannot reach a file outside the folder", async () => {
      const res = await get("/api/reference-file?filename=../../secret.txt");
      assert.strictEqual(res.status, 404, "path.basename leaves secret.txt, which is not in references/");
      assert.ok(!res.body.toString("utf8").includes("do not serve me"), "the file must not be served");
    });
    await checkAsync("a name that resolves to a directory is refused, not read", async () => {
      // `path.basename("..")` is `..`, and `references/..` is the outputs
      // directory — it exists, so an existsSync-only route would try to read a
      // directory and answer 500 with the absolute path in the error. This is
      // the case containment actually holds; basename alone does not.
      const res = await get("/api/reference-file?filename=..");
      assert.strictEqual(res.status, 404, `expected 404, got ${res.status}`);
      assert.ok(
        !res.body.toString("utf8").includes(root),
        "an error must not leak the server's absolute path"
      );
    });
    await checkAsync("a traversal that names a real file in the folder still works", async () => {
      const res = await get(`/api/reference-file?filename=../references/${storedName}`);
      assert.strictEqual(res.status, 200, "basename() keeps the last segment, which is the file itself");
    });
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(stored, { force: true });
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} reference-file checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
