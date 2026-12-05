/**
 * One progress bar for a model that arrives as several files.
 *
 * The Z-Image card says "File size: approx. 6.7 GB total" and then shows a bar
 * reading "284.1 MB of 319.8 MB — 52s left". Both are true and together they read
 * as a bug, which is how it was reported. The bar was tracking the *current file*
 * — first the 335 MB VAE, then the 2.5 GB encoder, then the 3.9 GB model — and it
 * restarted at 0% for each one, while the card above it talked about the set.
 *
 * The fix is to make the bar talk about the same thing the card does: bytes done
 * across all three files, against the 6.7 GB the card promised. Each file still
 * contributes its own progress, so the number moves smoothly *within* a file and
 * does not jump when one finishes.
 *
 * Sizes are binary (1 GB = 1024^3), matching the server's own formatBytes and
 * every other size this app prints. Getting this wrong is how the mismatch
 * started: the card's prose quoted 335 MB for a 319.8 MiB file, which is the same
 * bytes in two different unit systems, so the pieces summed to a total that did
 * not match the files. One convention, everywhere.
 */

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** Bytes as the card's own units. */
export function formatSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n <= 0) return "0 MB";
  if (n >= GB) return `${(n / GB).toFixed(1)} GB`;
  if (n >= MB) return `${(n / MB).toFixed(1)} MB`;
  return `${(n / 1024).toFixed(0)} KB`;
}

/** Seconds, short. */
export function formatDuration(seconds) {
  const value = Math.max(0, Math.round(Number(seconds) || 0));
  if (value < 60) return `${value}s`;
  const minutes = Math.floor(value / 60);
  const rest = value % 60;
  if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** "14.3 MB/s" -> bytes per second. Returns 0 when it is not a number yet. */
function parseSpeed(text) {
  const match = /([\d.]+)\s*([KMGT]B)\/s/i.exec(String(text || ""));
  if (!match) return 0;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const scale = { KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }[match[2].toUpperCase()] || 1;
  return value * scale;
}

/**
 * How far through the whole set we are.
 *
 * @param {object}   input
 * @param {Array}    input.files  [{ filename, label, expectedBytes }] in download order
 * @param {Array}    input.jobs   jobs from /api/download-progress, any of them
 * @param {string[]} input.done   filenames the server already lists as installed
 * @param {number}   input.now    injectable clock
 * @returns {null|object} null when there is nothing to aggregate
 */
export function describeSetDownload({ files, jobs = [], done = [], now = Date.now() } = {}) {
  const list = (Array.isArray(files) ? files : []).filter((file) => file && file.filename);
  if (list.length === 0) return null;

  const byName = new Map();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (job && job.filename) byName.set(String(job.filename), job);
  }
  const installed = new Set((Array.isArray(done) ? done : []).map(String));

  // A file counts as finished if the server lists it, or if its job ended without
  // an error. The server is believed first: a file on disk is not a guess.
  const tracked = list.map((file) => {
    const job = byName.get(String(file.filename));
    // The server's own Content-Length wins over the size written on the card: a
    // declared 335 MB for a file that is really 319.8 MB would leave the bar a
    // few hundred kB short of the end, which is exactly the kind of small
    // dishonesty this module exists to remove.
    const expected = Math.max(0, Number(job?.totalBytes) || 0) || Math.max(0, Number(file.expectedBytes) || 0);
    const finished = installed.has(String(file.filename)) || Boolean(job && !job.active && !job.error);
    const active = Boolean(job?.active);
    const total = Number(job?.totalBytes) || 0;
    const received = Number(job?.downloadedBytes) || 0;
    let fraction = 0;
    if (finished) fraction = 1;
    else if (active && total > 0) fraction = Math.min(1, Math.max(0, received / total));
    return { file, job, expected, finished, active, fraction, received, total };
  });

  // Nothing on this set has been touched: let the caller render the ordinary card.
  if (!tracked.some((entry) => entry.job || entry.finished)) return null;
  if (tracked.some((entry) => entry.expected <= 0)) return null; // sizes unknown: do not invent a total

  const totalExpected = tracked.reduce((sum, entry) => sum + entry.expected, 0);
  const doneBytes = tracked.reduce(
    (sum, entry) => sum + (entry.finished ? entry.expected : entry.fraction * entry.expected),
    0
  );
  const percent = Math.min(100, Math.max(0, (doneBytes / totalExpected) * 100));

  const activeEntry = tracked.find((entry) => entry.active);
  const firstPending = tracked.find((entry) => !entry.finished && !entry.active);
  const stepIndex = tracked.findIndex((entry) => entry.active);
  const step = stepIndex >= 0 ? stepIndex + 1 : tracked.filter((entry) => entry.finished).length;

  // Elapsed is the set's, not the file's: someone waiting on 6.7 GB does not care
  // that the current file started 52 seconds ago.
  const starts = tracked.map((entry) => Number(entry.job?.startedAt) || 0).filter((value) => value > 0);
  const startedAt = starts.length > 0 ? Math.min(...starts) : 0;
  const elapsed = startedAt > 0 ? Math.max(0, Math.round((now - startedAt) / 1000)) : 0;

  const speedText = String(activeEntry?.job?.speed || "");
  const bytesPerSecond = parseSpeed(speedText);
  const remaining = Math.max(0, totalExpected - doneBytes);
  const eta = bytesPerSecond > 0 ? Math.round(remaining / bytesPerSecond) : 0;

  const parts = [];
  if (speedText && !/^0\.0 MB\/s$/.test(speedText) && !/redirect/i.test(speedText)) parts.push(speedText);
  parts.push(`${formatSize(doneBytes)} of ${formatSize(totalExpected)}`);
  if (elapsed >= 1) parts.push(`${formatDuration(elapsed)} elapsed`);
  if (eta > 0 && activeEntry) parts.push(`${formatDuration(eta)} left`);

  // Which file is moving, by the name on the card rather than the filename — the
  // filename is what the bar used to show, and it is why "319.8 MB" looked like a
  // different download from "6.7 GB".
  const stage = activeEntry
    ? `${activeEntry.file.label || activeEntry.file.filename}`
    : firstPending
      ? `next: ${firstPending.file.label || firstPending.file.filename}`
      : "finishing";

  return {
    label: percent > 0 && percent < 100 ? `${Math.round(percent)}%` : percent >= 100 ? "100%" : "Starting…",
    percent,
    detail: parts.join(" • "),
    stage,
    step,
    steps: tracked.length,
    totalExpected,
    doneBytes,
    elapsed,
    eta,
    files: tracked.map((entry) => ({
      filename: entry.file.filename,
      label: entry.file.label,
      expectedBytes: entry.expected,
      finished: entry.finished,
      active: entry.active,
      fraction: entry.finished ? 1 : entry.fraction,
    })),
  };
}

/**
 * Which card owns a download that several models share.
 *
 * Z-Image Q4_K and Q3_K download the *same* VAE and the *same* Qwen encoder — one
 * copy each on disk, shared by both quants. Matching jobs by filename therefore
 * matched both cards, and clicking Q4 made the Q3 card claim the download too:
 *
 *   Q4 card: "2% — the VAE"
 *   Q3 card: "2% — the VAE"     ← nothing was downloading for Q3
 *
 * Both cards showed "Downloading" and both buttons were disabled, so the click
 * that started one model looked like it had started two, and the one the owner
 * actually chose could not be told from the one they did not.
 *
 * The rule, in order:
 *   1. the model the click was meant for, when the page knows it;
 *   2. otherwise a model whose own file is downloading;
 *   3. otherwise the first model whose companion is downloading — first in the
 *      list, so a download restored after a reload still appears on exactly one
 *      card rather than on all of them.
 *
 * @returns {string|null} the filename of the model that owns the download
 */
export function pickSetOwner(models, jobs = [], target = null) {
  const list = (Array.isArray(models) ? models : []).filter((model) => model && model.filename);
  const active = new Set(
    (Array.isArray(jobs) ? jobs : [])
      .filter((job) => job && job.active && job.filename)
      .map((job) => String(job.filename))
  );
  if (target && list.some((model) => String(model.filename) === String(target))) {
    return String(target);
  }
  const own = list.find((model) => active.has(String(model.filename)));
  if (own) return String(own.filename);
  const shared = list.find((model) =>
    (Array.isArray(model.requiredFiles) ? model.requiredFiles : []).some((file) =>
      active.has(String(file?.filename))
    )
  );
  return shared ? String(shared.filename) : null;
}
