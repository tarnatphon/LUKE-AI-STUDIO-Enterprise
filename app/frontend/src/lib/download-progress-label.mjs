/**
 * What a download is doing, in words, with a clock.
 *
 * The card used to print "Preparing" whenever `progress` was 0, and the only
 * detail line was `speed`. So a redirect — a real, normal step that can take
 * seconds — displayed as "Preparing / Following redirect" with an empty bar and
 * no indication of whether anything was happening. There was no percentage and no
 * time, which is exactly what someone watching a 6.7 GB download needs.
 *
 * Lives here rather than inside ModelManager so the wording can be tested without
 * a browser: the states below are a correctness surface, not decoration. Rendering
 * "0%" for an unknown size, or "Preparing" for a finished redirect, is the bug this
 * module exists to prevent.
 */

/** Seconds as something a person can read. Deliberately not a duration library. */
export function formatElapsed(seconds) {
  const value = Math.max(0, Math.round(Number(seconds) || 0));
  if (value < 60) return `${value}s`;
  const minutes = Math.floor(value / 60);
  const rest = value % 60;
  if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder === 0 ? `${hours}h` : `${hours}h ${remainder}m`;
}

function bytes(value) {
  const n = Number(value) || 0;
  if (n <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  let scaled = n;
  while (scaled >= 1024 && index < units.length - 1) {
    scaled /= 1024;
    index += 1;
  }
  return `${scaled.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

/**
 * The two strings the card needs: a big percentage and a line of detail.
 *
 * @param {object|null} job  a download job from /api/download-progress
 * @param {number} now       injectable clock, so elapsed time is testable
 */
export function describeDownload(job, now = Date.now()) {
  if (!job || typeof job !== "object") return { label: "Preparing", detail: "", percent: 0 };

  const progress = Number(job.progress);
  const startedAt = Number(job.startedAt) || 0;
  const elapsed = startedAt > 0 ? Math.max(0, Math.round((now - startedAt) / 1000)) : 0;
  const speed = String(job.speed || "");

  let label;
  if (progress > 0) {
    // A finished transfer reads 100%, never "Done" — the card swaps to an
    // Installed button at that point and the bar is a record of what happened.
    label = `${Math.min(100, Math.round(progress))}%`;
  } else if (progress === -1) {
    // The server's own "no Content-Length": a percentage would be a lie.
    label = "Downloading";
  } else if (/redirect/i.test(speed)) {
    label = "Connecting…";
  } else {
    label = "Starting…";
  }

  const parts = [];
  // "0.0 MB/s" is the placeholder before the first measurement; printing it makes
  // a working download look stalled.
  if (speed && !/^0\.0 MB\/s$/.test(speed) && !/redirect/i.test(speed)) parts.push(speed);
  if (Number(job.totalBytes) > 0 && Number(job.downloadedBytes) > 0) {
    parts.push(`${bytes(job.downloadedBytes)} of ${bytes(job.totalBytes)}`);
  } else if (Number(job.downloadedBytes) > 0) {
    parts.push(`${bytes(job.downloadedBytes)} received`);
  }
  if (elapsed >= 1) parts.push(`${formatElapsed(elapsed)} elapsed`);
  if (progress > 0 && Number(job.eta) > 0) parts.push(`${formatElapsed(job.eta)} left`);

  return {
    label,
    detail: parts.join(" • "),
    percent: Math.min(100, Math.max(0, Number.isFinite(progress) && progress > 0 ? progress : 0)),
    elapsed,
  };
}
