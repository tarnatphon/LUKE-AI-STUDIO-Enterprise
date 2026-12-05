#!/usr/bin/env node
/**
 * "Is it downloading?" — answered from the running app, in one line.
 *
 *   cd /Volumes/AI && node scripts/tools/model-status.mjs
 *
 * Written because the honest answer to that question kept being "check a folder and
 * guess". A `.part` file proves bytes are moving, but its absence is ambiguous: the
 * download may have finished, may never have started, or may have died and been
 * cleaned up. Only the server knows which, and asking it by hand means two curl
 * calls whose JSON nobody wants to read at a terminal.
 *
 * Read-only. It fetches the two status endpoints and prints a sentence. It never
 * starts, stops or downloads anything.
 */

import { readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Where the app keeps the three kinds of model. */
const FOLDERS = [
  { kind: "image", dir: path.join(ROOT, "app", "models") },
  { kind: "text", dir: path.join(ROOT, "app", "llm-models") },
  { kind: "speech", dir: path.join(ROOT, "app", "speech-models") },
];

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function fmt(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "0 MB";
  if (n >= GB) return `${(n / GB).toFixed(1)} GB`;
  return `${(n / MB).toFixed(0)} MB`;
}

/**
 * The whole report as text, from the two answers the server gives.
 *
 * Pure, so the wording can be tested without a server — and the wording is the
 * point: "nothing downloading" and "nothing was ever downloaded" must not read the
 * same, or the tool repeats the ambiguity it exists to remove.
 */
export function describeStatus(progress, models, { folders = FOLDERS } = {}) {
  const p = progress && typeof progress === "object" ? progress : {};
  const list = Array.isArray(models?.models) ? models.models : [];
  const running = (Array.isArray(p.downloads) ? p.downloads : []).filter((job) => job?.active);
  const partials = Array.isArray(p.partials) ? p.partials : [];
  const finished = (Array.isArray(p.downloads) ? p.downloads : []).filter((job) => job && !job.active);
  const lastFinished = finished[finished.length - 1];
  const lines = [];

  if (running.length > 0) {
    for (const job of running) {
      const done = fmt(job.downloadedBytes);
      const total = Number(job.totalBytes) > 0 ? fmt(job.totalBytes) : "size not known yet";
      lines.push(`DOWNLOADING  ${job.filename} — ${Number(job.progress) || 0}% of ${total} — ${done} received — ${job.speed || "starting"}`);
    }
  } else if (partials.length > 0) {
    for (const item of partials) {
      lines.push(`STOPPED      ${item.filename} — ${fmt(item.bytes)} already on disk, but only as a .part file`);
    }
    lines.push("             Nothing is running. Start that download again in AI Library and it resumes from the beginning.");
  } else if (lastFinished?.error) {
    lines.push(`FAILED       ${lastFinished.filename} — ${lastFinished.error}`);
  } else if (lastFinished) {
    lines.push(`FINISHED     ${lastFinished.filename} — completed, ${fmt(lastFinished.downloadedBytes)}`);
  } else {
    lines.push("IDLE         Nothing is downloading, and no half-finished file was left behind.");
  }

  // What is actually on disk. A set appears once, at its real total, so "3.9 GB"
  // here means the diffusion file alone and not a complete model.
  if (list.length === 0) {
    lines.push("");
    lines.push("No models installed.");
    const present = folders.filter((folder) => existsSync(folder.dir));
    if (present.length > 0) {
      lines.push(`${present.map((folder) => path.relative(ROOT, folder.dir)).join(", ")} ${present.length === 1 ? "exists" : "exist"} but ${present.length === 1 ? "holds" : "hold"} no model files.`);
    }
  } else {
    lines.push("");
    lines.push(`Installed (${list.length}):`);
    for (const model of list) {
      const set = model.modelSet;
      let state;
      if (!set) {
        state = "single file";
      } else if (set.complete) {
        const files = Number(model.setFileCount) || 0;
        state = files > 1 ? `complete set of ${files} files` : "complete set";
      } else {
        state = `INCOMPLETE — still needs ${(set.missing || []).join(" and ")}`;
      }
      lines.push(`  ${model.filename} — ${model.size || fmt(model.sizeBytes)} — ${state}`);
    }
  }

  return lines.join("\n");
}

/**
 * Is the server answering with the code that is on disk?
 *
 * `/api/download-progress` and `/api/models` are computed by the *running process*.
 * `./mac.sh` starts a server and leaves it up, so a `git pull` under a live app
 * changes the checkout without changing the answers: the process keeps serving what
 * it loaded at boot. That is not hypothetical — it reported a complete Z-Image set
 * as three unrelated "single file" rows, because the set folding did not exist in
 * the commit that process was running. Every line of that report was true of the
 * old server and false of the folder.
 *
 * The fix is not to guess, it is to say so. /api/health already compares the commit
 * the process booted from against the commit in the checkout.
 *
 * @returns {string[]} warning lines, empty when the server matches the disk
 */
export function describeStaleness(health) {
  if (!health || typeof health !== "object") return [];
  const short = (value) => String(value || "").slice(0, 7);
  const running = health.process?.commit;
  const onDisk = health.source?.commit;
  const lines = [];
  if (running && onDisk && running !== onDisk) {
    lines.push(`STALE SERVER This app started on ${short(running)} but the checkout is at ${short(onDisk)}.`);
  } else if (health.restartRequired === true) {
    lines.push("STALE SERVER This app is older than the code on disk.");
  } else {
    return [];
  }
  lines.push("             The list below is that older build's answer, not what the folder holds now.");
  lines.push("             Restart it (./mac.sh) and run this again before trusting it.");
  return lines;
}

/** Any ".part" file anywhere the app downloads into, as a last-resort check. */
export function findPartialFiles(folders = FOLDERS) {
  const found = [];
  for (const folder of folders) {
    let names = [];
    try {
      names = readdirSync(folder.dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".part")) continue;
      try {
        const stat = statSync(path.join(folder.dir, name));
        if (stat.isFile()) found.push({ filename: name.slice(0, -".part".length), bytes: stat.size });
      } catch {
        // A file that vanished between listing and reading is not worth reporting.
      }
    }
  }
  return found;
}

async function main() {
  const port = process.env.PORT || process.env.FRONTEND_PORT || "1420";
  const base = `http://127.0.0.1:${port}`;
  const ask = async (route) => {
    try {
      const response = await fetch(`${base}${route}`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  };

  console.log("");
  const progress = await ask("/api/download-progress");
  if (!progress) {
    console.log(`CANNOT ASK   The app is not answering on ${base}.`);
    console.log("");
    const partials = findPartialFiles();
    if (partials.length > 0) {
      for (const item of partials) {
        console.log(`             Found a partial download: ${item.filename} (${fmt(item.bytes)}).`);
      }
    }
    console.log("             Start it with ./mac.sh for the full picture.");
    console.log("");
    process.exitCode = 1;
    return;
  }

  const models = (await ask("/api/models")) || { models: [] };
  // Warn first: the warning is about the lines that follow it.
  const stale = describeStaleness(await ask("/api/health"));
  if (stale.length > 0) {
    for (const line of stale) console.log(line);
    console.log("");
  }
  console.log(describeStatus(progress, models));
  console.log("");
}

// Only run when executed directly, so a test can import the formatter.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`Could not read status: ${error.message}`);
    process.exit(1);
  });
}
