/**
 * Where a reference image's bytes live, and what the browser may forget.
 *
 * The Generator keeps its reference list in localStorage under
 * `image-generator-references`, and every entry used to carry a full-resolution
 * photo as a base64 data URL. Three things follow from that, none of them
 * visible until they bite:
 *
 *   1. localStorage is roughly 5 MB per origin. Four phone photos fill it. The
 *      write then throws, and because the failure is caught and logged as a
 *      warning, the user loses every reference on the next reload.
 *   2. The same base64 blobs were sent with *every* generate request, and
 *      `reference_images` is a field the pinned engine ignores entirely.
 *   3. The same blobs were written into each output's metadata JSON.
 *
 * The upload route (`POST /api/references/upload`) already writes the file to
 * disk under `app/outputs/references/` and returns `reference.existingPath`.
 * The browser only needs to remember *where*, not the bytes:
 *
 *   - a reference with a disk copy persists as metadata + `url`, no `src`
 *   - the bytes are fetched back on demand (`referenceFileUrl`)
 *   - anything with no disk copy (upload failed, server offline) keeps its
 *     inline source, but under a shared byte budget, newest first
 *
 * Nothing is dropped silently: `toPersistedReferences` reports which sources
 * were left out, and marks those entries `sourceMissing` so the panel can say
 * "upload it again" instead of generating from nothing.
 *
 * Pure module — no React, no DOM beyond the FileReader default in
 * `blobToDataUrl`, so the branches can be tested without a browser.
 */

/** Same key the Generator has always used, so existing references still load. */
export const REFERENCE_STORAGE_KEY = "image-generator-references";

/**
 * How many bytes (characters) of inline base64 may be written. localStorage
 * stores UTF-16, so the real cost is about twice this — leaving room for the
 * settings blob and the other keys in the same origin.
 */
export const REFERENCE_SOURCE_BUDGET_BYTES = 1_600_000;

const REFERENCE_FILE_ROUTE = "/api/reference-file";

export function isDataUrl(value) {
  return typeof value === "string" && value.startsWith("data:");
}

/** The file name inside a path, whoever wrote the path. */
export function referenceFileName(pathOrUrl) {
  const raw = String(pathOrUrl || "").trim();
  if (!raw) return "";
  // `/api/reference-file?filename=ref-a.png` names the file in its query, not
  // in its path — the path segment there is just the route.
  const query = raw.match(/[?&]filename=([^&#]+)/);
  if (query) return decodeURIComponent(query[1]);
  const withoutQuery = raw.split("?")[0].split("#")[0];
  const parts = withoutQuery.split(/[\\/]/).filter(Boolean);
  return parts.length ? decodeURIComponent(parts[parts.length - 1]) : "";
}

/**
 * The URL that serves one stored reference image.
 *
 * `GET /api/reference-file` takes a plain file name — it is the disk-backed twin
 * of `/api/output-file`, which runs `path.basename()` on its argument and so can
 * never reach into the `references/` subfolder. Callers should pass the name or
 * a path; passing a whole URL is tolerated.
 */
export function referenceFileUrl(pathOrUrl) {
  const name = referenceFileName(pathOrUrl);
  if (!name) return "";
  return `${REFERENCE_FILE_ROUTE}?filename=${encodeURIComponent(name)}`;
}

/**
 * A reference's disk URL, from whatever the upload route (or an older record)
 * left behind: an explicit `url`, an asset's `existingPath`, or a bare path.
 *
 * Uploads are content-addressed (`ref-<sha256>.png`), so the same name is
 * always the same bytes and the server may cache it forever.
 */
export function referenceUrlFromAsset(input) {
  if (!input) return "";
  const direct = typeof input.url === "string" ? input.url.trim() : "";
  if (direct.startsWith(REFERENCE_FILE_ROUTE)) return direct;
  const path =
    (typeof input === "object" && (input.existingPath || input.path || input.file || input.image)) || "";
  if (!path) return "";
  return referenceFileUrl(path);
}

/**
 * The persisted shape of the reference list.
 *
 * @param {Array<object>} items       the in-memory references
 * @param {object} [options]
 * @param {number} [options.budgetBytes] inline base64 budget
 * @returns {{items: Array<object>, droppedSourceIds: string[], keptSourceIds: string[],
 *            sourceBytes: number, droppedSourceNames: string[]}}
 *   `items` is a new array; the input is never mutated.
 */
export function toPersistedReferences(items, options = {}) {
  const budget = Number.isFinite(options.budgetBytes)
    ? Math.max(0, Number(options.budgetBytes))
    : REFERENCE_SOURCE_BUDGET_BYTES;

  const list = Array.isArray(items) ? items : [];
  const droppedSourceIds = [];
  const droppedSourceNames = [];
  const keptSourceIds = [];
  let sourceBytes = 0;

  // Newest first wins: the reference somebody just added is the one they expect
  // to still be there after a reload.
  const order = list
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const at = Date.parse(a.item?.createdAt || "") || 0;
      const bt = Date.parse(b.item?.createdAt || "") || 0;
      if (bt !== at) return bt - at;
      return b.index - a.index;
    });

  const spend = new Map();
  for (const { item } of order) {
    const src = typeof item?.src === "string" ? item.src : "";
    if (!isDataUrl(src)) continue;
    const hasDiskCopy = Boolean(referenceUrlFromAsset(item));
    if (hasDiskCopy) {
      // The bytes are already on disk; the browser does not need them.
      spend.set(item, "disk");
      continue;
    }
    if (sourceBytes + src.length <= budget) {
      sourceBytes += src.length;
      keptSourceIds.push(item?.id);
      spend.set(item, "keep");
    } else {
      droppedSourceIds.push(item?.id);
      droppedSourceNames.push(String(item?.name || item?.originalName || item?.id || "reference"));
      spend.set(item, "drop");
    }
  }

  const persisted = list.map((item) => {
    const src = typeof item?.src === "string" ? item.src : "";
    const url = referenceUrlFromAsset(item) || (typeof item?.url === "string" ? item.url : "");
    const decision = spend.get(item);
    const next = { ...item };

    if (url) next.url = url;
    else delete next.url;

    // Already a URL, or never had inline bytes: nothing to decide.
    if (!isDataUrl(src)) {
      delete next.src;
      if (url) delete next.sourceMissing;
      return next;
    }

    if (decision === "keep") return next;

    if (decision === "disk") {
      // The bytes are on disk and the URL points at them: dropping the inline
      // copy loses nothing, so this is not a "missing source".
      delete next.src;
      delete next.sourceMissing;
      return next;
    }

    // Over budget and no disk copy: the bytes cannot go in localStorage, and
    // the entry must not look usable when it is not.
    delete next.src;
    next.sourceMissing = true;
    return next;
  });

  return { items: persisted, droppedSourceIds, droppedSourceNames, keptSourceIds, sourceBytes };
}

/**
 * References that are remembered by URL (or asset id) only and need their bytes
 * fetched back. A record written before this module existed carries an
 * `assetId` but no `url`; the caller resolves that through the asset registry.
 */
export function referencesNeedingHydration(items, { attempted = [] } = {}) {
  const tried = new Set(Array.isArray(attempted) ? attempted : []);
  return (Array.isArray(items) ? items : []).filter((item) => {
    if (!item || isDataUrl(item.src)) return false;
    if (!referenceUrlFromAsset(item) && !item.assetId) return false;
    return !tried.has(item.id);
  });
}

/** One reference is usable when its bytes are in hand or reachable on disk. */
export function referenceHasSource(item) {
  if (!item) return false;
  if (isDataUrl(item.src)) return true;
  return Boolean(referenceUrlFromAsset(item));
}

/** Read a Blob/File as a base64 data URL. Injectable reader, for tests. */
export function blobToDataUrl(blob, readerFactory = () => new FileReader()) {
  return new Promise((resolve, reject) => {
    const reader = readerFactory();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not read the file"));
    reader.readAsDataURL(blob);
  });
}

/**
 * A sentence for the panel when the budget forced some sources out. Returns ""
 * when nothing was dropped, so the caller can render it unconditionally.
 */
export function describeDroppedSources(names) {
  const list = (Array.isArray(names) ? names : []).filter(Boolean);
  if (list.length === 0) return "";
  const shown = list.slice(0, 3).join(", ");
  const more = list.length > 3 ? ` and ${list.length - 3} more` : "";
  const plural = list.length === 1 ? "reference" : "references";
  return `${list.length} ${plural} could not be kept in the browser (${shown}${more}) — upload ${list.length === 1 ? "it" : "them"} again to use ${list.length === 1 ? "it" : "them"}.`;
}
