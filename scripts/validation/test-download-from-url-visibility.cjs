#!/usr/bin/env node
"use strict";

/**
 * "Download Model from URL" must never look like nothing happened.
 *
 * The report was that a download appeared not to be running. Three separate ways
 * the screen could stay idle were found by driving the real server rather than
 * reading the code:
 *
 *   1. `/api/download-model` answers **409** when that filename is already
 *      downloading, with the message "already downloading". The client did
 *      `if (res && res.ok)` and had **no else** — the explanation was discarded
 *      and the URL box silently cleared.
 *   2. A download that fails in its first second is finished before the first
 *      poll. `startProgressPolling` only reports an error it catches while a job
 *      is still tracked, so a fast failure produced no message at all.
 *   3. A killed download leaves `<name>.part` on disk. Nothing listed it, so the
 *      space was gone and the panel said "0 active downloads".
 *
 * Each check below names the defect it stops from coming back.
 *
 * Run: node scripts/validation/test-download-from-url-visibility.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const MANAGER = path.join(root, "app", "frontend", "src", "components", "ModelManager.jsx");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");

const manager = fs.readFileSync(MANAGER, "utf8");
const server = fs.readFileSync(SERVER, "utf8");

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

/** The body of downloadByUrl, which is where the silent failure lived. */
function downloadFn() {
  const at = manager.indexOf("const downloadByUrl = async");
  assert.ok(at > 0, "downloadByUrl must exist");
  return manager.slice(at, manager.indexOf("const watchDownloadStart", at));
}

function main() {
  console.log("=== 1. The server's refusal reaches the user ===");
  check("a non-ok answer is handled, not ignored", () => {
    const fn = downloadFn();
    assert.match(fn, /if \(!res\.ok\)/, "the client must branch on a refused start");
    assert.match(fn, /res\.error/, "and show what the server said");
  });
  check("an unanswered request is not mistaken for success", () => {
    assert.match(downloadFn(), /if \(!res\) \{/, "a null response must be handled too");
  });
  check("the message quotes the server rather than inventing one", () => {
    const at = manager.indexOf('title: "Download Not Started"');
    const block = manager.slice(at, at + 700);
    assert.match(block, /res\.error \|\|/, "the server's own words come first");
  });
  check("the server still sends the reason it used to send", () => {
    // The 409 is the case that was swallowed; it must not be watered down to 400.
    const at = server.indexOf('"/api/download-model"');
    const fn = server.slice(at, at + 600);
    assert.match(fn, /json\(res, 409/, "a duplicate start stays a 409");
    assert.match(fn, /err\.message/);
  });
  check("the duplicate-download refusal is still raised in the downloader", () => {
    assert.match(server, /is already downloading/);
  });

  console.log("\n=== 2. A download that dies at once is reported ===");
  check("the first second of a download is watched", () => {
    assert.match(manager, /watchDownloadStart\(expectedFilename, res\.downloadId\)/);
  });
  check("a job that has already vanished says so", () => {
    const at = manager.indexOf("const watchDownloadStart =");
    const block = manager.slice(at, at + 1800);
    assert.match(block, /Download Not Running/, "a download with no record must not be silent");
  });
  check("a job that failed before the first poll reports its error", () => {
    const at = manager.indexOf("const watchDownloadStart =");
    const block = manager.slice(at, at + 1800);
    assert.match(block, /Download Failed/);
    assert.match(block, /mine\.error/);
  });

  console.log("\n=== 3. Leftover partial files are visible ===");
  check("the server lists .part files", () => {
    assert.match(server, /function listPartialDownloads/);
    assert.match(server, /\.part/);
  });
  check("it reports them with every progress answer", () => {
    const at = server.indexOf('"/api/download-progress"');
    const block = server.slice(at, at + 2200);
    assert.match(block, /partials/);
    assert.match(block, /listPartialDownloads/);
  });
  check("only real files are listed, and the list is capped", () => {
    // This runs on a poll that fires once a second.
    const at = server.indexOf("function listPartialDownloads");
    const block = server.slice(at, at + 1100);
    assert.match(block, /isFile\(\)/, "a directory named *.part is not a partial file");
    assert.match(block, /found\.length >= 20/);
  });
  check("the panel shows them when nothing is downloading", () => {
    assert.match(manager, /activeDownloadJobs\.length === 0 && partialDownloads\.length > 0/);
    assert.match(manager, /previous download left/);
  });
  check("it is read when the panel opens, not only after a download", () => {
    // A stuck file from a previous session is exactly the silent case.
    // Found by its comment, not by distance from the state declaration: the
    // effect sits with the other lifecycle code, well below the useState block.
    const at = manager.indexOf("Ask once on open");
    assert.ok(at > 0, "the panel must read partials when it opens");
    const block = manager.slice(at, at + 700);
    assert.match(block, /getDownloadProgress\(\)/, "and ask the server for them");
    assert.match(block, /\}, \[\]\)/, "once, on mount");
  });

  console.log("\n=== 4. What still proves it is running ===");
  check("the server names every download as it starts", () => {
    // The most reliable external signal: this line appears in the terminal the
    // moment the request is accepted.
    assert.match(server, /\[download\] Starting download of/);
  });
  check("the .part file is written to disk while it runs", () => {
    assert.match(server, /const tempPath = `\$\{destPath\}\.part`/);
    assert.match(server, /createWriteStream\(tempPath\)/);
  });
  check("progress reaches a percentage", () => {
    assert.match(server, /downloadedBytes/);
    assert.match(manager, /job\.progress/);
  });

  console.log("\n=== 5. Nothing regressed for the models that already worked ===");
  check("the success path still polls and refreshes the list", () => {
    const fn = downloadFn();
    assert.match(fn, /startProgressPolling\(expectedFilename\)/);
  });
  check("a failed start does not leave a stale queue behind", () => {
    const at = manager.indexOf("if (!res.ok) {");
    const block = manager.slice(at, at + 600);
    assert.match(block, /modelDownloadQueueRef\.current = \[\]/, "a refused start must not resume later");
  });

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} download-visibility checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main();
