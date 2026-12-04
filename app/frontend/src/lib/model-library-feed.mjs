/**
 * The AI Library, refreshed from Hugging Face instead of from a list in this repo.
 *
 * Every category was a hand-written array in ModelManager.jsx: five image models,
 * a dozen text models, and so on. That list goes stale the day it is written —
 * the image entries were all SD 1.5 and SDXL, two architectures behind — and
 * nothing ever refreshed it. The fix is not a newer hardcoded list, which would
 * decay the same way, but a feed the running app can ask for.
 *
 * What this module does, and deliberately does not:
 *
 *   - It maps a Hugging Face model record into the shape the library renders.
 *   - It **refuses** entries the app cannot actually load. A newer checkpoint is
 *     only a good recommendation if this app can start it, so `/sdapi` single-file
 *     checkpoints pass, and multi-file architectures (Z-Image, Qwen-Image, FLUX)
 *     do not — see `isLoadableImageModel`. Recommending one would move the failure
 *     from "old models" to "downloaded 6 GB that cannot be opened".
 *   - It never invents a download URL. The URL comes from the record the feed
 *     returned; if a record carries none, the entry is dropped rather than given a
 *     guessed path that would 404 on the user's machine.
 *   - It is pure: the network call lives in the server. That keeps the rules
 *     testable without a browser or a live network, and keeps them in one place
 *     instead of inside a 3,000-line component.
 *
 * A failure to fetch is not an error the user needs to act on: the caller falls
 * back to the bundled list, and says so quietly.
 */

/** Which Hugging Face `pipeline_tag` (or search term) backs each category. */
export const FEED_CATEGORIES = {
  image: {
    // `text-to-image` is the tag Stable Diffusion checkpoints carry.
    pipelineTag: "text-to-image",
    search: "text-to-image",
  },
  text: {
    // llama.cpp builds are tagged `text-generation`; the search narrows to GGUF.
    pipelineTag: "text-generation",
    search: "gguf",
  },
  speech: {
    pipelineTag: "automatic-speech-recognition",
    search: "whisper ggml",
  },
  tts: {
    pipelineTag: "text-to-speech",
    search: "kokoro onnx",
  },
};

/**
 * Architecture names that need `--diffusion-model` plus a separate VAE and text
 * encoder. This app's launcher passes `--model` only, so it cannot start them.
 * Kept in step with `getModelLoadIssue()` in serve.cjs, which refuses the same
 * names at load time; the feed must not recommend what the loader will reject.
 */
export const MULTI_FILE_ARCHITECTURES = [
  "z_image",
  "z-image",
  "zimage",
  "qwen",
  "hidream",
  "hunyuan",
  "wan",
  "flux",
];

/** Extensions this app can load, per category. */
const LOADABLE_EXTENSIONS = {
  image: [".safetensors", ".ckpt"],
  text: [".gguf"],
  speech: [".bin"],
  tts: [".json"],
};

/** Files inside a repo that are never the model itself. */
const NOT_WEIGHTS = /(^|\/)(README|LICENSE|\.gitattributes|\.gitignore|config\.json|tokenizer|vocab|merges|special_tokens)/i;

/**
 * Folders in a `diffusers` layout that hold *one component* of a pipeline.
 *
 * `unet/diffusion_pytorch_model.safetensors` is a .safetensors file, passes a naive
 * extension check, and loads nothing on its own — the pipeline also needs `vae/`
 * and `text_encoder/`, which is the multi-file launch this app does not implement.
 * A whole single-file checkpoint sits at the repo root, not inside one of these.
 */
const COMPONENT_DIR = /(^|\/)(unet|vae|text_encoder|text_encoder_2|transformer|scheduler|feature_extractor|safety_checker|controlnet|decoder|encoder)\//i;

export function fileExtension(name) {
  const match = String(name || "").match(/\.[a-z0-9]+$/i);
  return match ? match[0].toLowerCase() : "";
}

/**
 * Can this app actually start this image checkpoint?
 *
 * A single-file `.safetensors`/`.ckpt` that is not one of the multi-file
 * architectures. Anything else is a download that ends in "this model needs extra
 * files", so it has no business in a list of recommendations.
 */
export function isLoadableImageModel(name) {
  const lower = String(name || "").toLowerCase();
  if (!lower) return false;
  if (!LOADABLE_EXTENSIONS.image.includes(fileExtension(lower))) return false;
  if (lower.endsWith(".gguf")) return false; // diffusion-only component, needs a VAE
  return !MULTI_FILE_ARCHITECTURES.some((arch) => new RegExp(`${arch}[-_. ]?(image|edit)?`, "i").test(lower) && lower.includes(arch));
}

/**
 * The file inside a repo record that the app should download, or null.
 *
 * Prefers a single-file checkpoint. A repo with several candidates is ambiguous,
 * and guessing between `-fp16` and `-fp32` is how users end up with a 12 GB
 * download they did not want, so the largest loadable file wins and nothing else
 * is offered.
 */
export function pickModelFile(files, category) {
  const allowed = LOADABLE_EXTENSIONS[category] || [];
  const candidates = (Array.isArray(files) ? files : [])
    .filter((file) => file && typeof file.path === "string")
    .filter((file) => !NOT_WEIGHTS.test(file.path))
    // A pipeline component is not a checkpoint, whatever its extension.
    .filter((file) => !COMPONENT_DIR.test(file.path))
    .filter((file) => allowed.includes(fileExtension(file.path)))
    .filter((file) => file.size !== 0)
    .filter((file) => (category === "image" ? isLoadableImageModel(file.path) : true));

  if (candidates.length === 0) return null;
  // A split file (`model-00001-of-00002.safetensors`) is one piece of a larger
  // model and loads nothing on its own.
  const whole = candidates.filter((file) => !/-\d{5}-of-\d{5}/.test(file.path));
  const usable = whole.length > 0 ? whole : candidates;
  return usable.sort((a, b) => (b.size || 0) - (a.size || 0))[0];
}

/** Bytes to the same human strings the bundled library uses. */
export function formatSize(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return "Unknown";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  const scaled = value / 1024 ** index;
  return `${scaled.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

/**
 * Which machine tiers can run this model.
 *
 * The library already had this idea — `recommendedTiers` — but as a hand-written
 * field. Deriving it from the file size is honest about what it is: a proxy. A
 * model larger than the machine's memory cannot be loaded at all, so that is the
 * rule, with the tier boundaries the rest of the app uses.
 */
export function recommendationTiers(sizeBytes) {
  const gb = (Number(sizeBytes) || 0) / 1024 ** 3;
  if (gb <= 0) return [];
  const tiers = [];
  if (gb <= 3) tiers.push("Low");
  if (gb <= 8) tiers.push("Mid");
  tiers.push("High");
  return tiers;
}

/**
 * One Hugging Face record -> one library entry, or null when it would not work.
 *
 * @param {object} record   a model object from the feed, with `files` resolved
 * @param {string} category image | text | speech | tts
 * @param {string} baseUrl  the host that serves repo files, no trailing slash
 */
export function entryFromRecord(record, category, baseUrl = "https://huggingface.co") {
  if (!record || typeof record.id !== "string" || !record.id.includes("/")) return null;
  const file = pickModelFile(record.files, category);
  if (!file) return null;

  const filename = file.path.split("/").pop();
  const url = `${baseUrl}/${record.id}/resolve/main/${file.path.split("/").map(encodeURIComponent).join("/")}`;
  const downloads = Number(record.downloads) || 0;
  const likes = Number(record.likes) || 0;

  return {
    name: record.id,
    filename,
    format: fileExtension(filename).replace(".", "").toUpperCase() || "File",
    approxSize: formatSize(file.size),
    resolution: category === "image" ? "1024x1024" : "N/A",
    notes: [
      typeof record.pipeline_tag === "string" && record.pipeline_tag !== FEED_CATEGORIES[category]?.pipelineTag
        ? record.pipeline_tag.replace(/-/g, " ")
        : "",
      downloads > 0 ? `${downloads.toLocaleString("en-US")} downloads` : "",
      likes > 0 ? `${likes.toLocaleString("en-US")} likes` : "",
    ].filter(Boolean).join(" · ") || "From Hugging Face.",
    url,
    recommendedTiers: recommendationTiers(file.size),
    sizeBytes: Number(file.size) || 0,
    // Provenance, so the UI can mark these apart from the bundled list and a
    // later session can tell where an entry came from.
    source: "huggingface-live",
    repoId: record.id,
    downloads,
    likes,
  };
}

/**
 * A whole feed -> library groups, newest-and-most-used first.
 *
 * Records are de-duplicated by `filename` as well as by repo: two repos shipping
 * the same `model.safetensors` would otherwise appear as two identical rows.
 */
export function buildLibraryFromFeed(records, category, { baseUrl = "https://huggingface.co", limit = 12 } = {}) {
  const seenFiles = new Set();
  const seenRepos = new Set();
  const items = [];

  for (const record of Array.isArray(records) ? records : []) {
    if (seenRepos.has(record?.id)) continue;
    const entry = entryFromRecord(record, category, baseUrl);
    if (!entry) continue;
    const key = `${entry.filename}`.toLowerCase();
    if (seenFiles.has(key)) continue;
    seenRepos.add(record.id);
    seenFiles.add(key);
    items.push(entry);
    if (items.length >= limit) break;
  }

  if (items.length === 0) return [];
  return [{ group: "Latest from Hugging Face", items, live: true }];
}
