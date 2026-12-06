// Tauri API helper for desktop mode, falling back to HTTP/Mock in browser
import { invoke } from "@tauri-apps/api/core";
// The img2img step rule, shared with the server (scripts/server/social-agency-runtime.cjs
// requires the same file) so the Generator and the Social Agency cannot drift apart.
// It is CommonJS, so take the default export and destructure it.
import img2imgSteps from "../../../../scripts/server/img2img-steps.cjs";
// Which settings actually produce a good image for a given model on a given
// machine, and the exact body /sdapi/v1/txt2img expects. Shared with
// scripts/server/serve.cjs, which publishes the same recommendations on
// GET /api/hardware-specs, so "Auto (this machine)" means the same thing on
// both sides of the wire.
import imageQuality from "../../../../scripts/server/image-quality.cjs";

const { planImg2ImgSteps, DEFAULT_IMG2IMG_DENOISE, DENOISE_GUIDANCE_MIN, DENOISE_GUIDANCE_MAX } = img2imgSteps;
const { planImageQuality, buildTxt2ImgBody, detectModelFamily } = imageQuality;

// Helper to check if running inside Tauri desktop container
export const isTauri = () => {
  return typeof window !== "undefined" && window.__TAURI_INTERNALS__ !== undefined;
};

const DEFAULT_CHAT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_IMAGE_TIMEOUT_MS = 30 * 60 * 1000;
const STREAM_IDLE_TIMEOUT_MS = 2 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createLinkedAbortSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timeoutId = null;

  const abortFromParent = () => controller.abort(parentSignal?.reason || new DOMException("Request aborted.", "AbortError"));

  if (parentSignal?.aborted) {
    abortFromParent();
  } else if (parentSignal) {
    parentSignal.addEventListener("abort", abortFromParent, { once: true });
  }

  if (timeoutMs && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      controller.abort(new DOMException("Request timed out but the local job may still be running.", "TimeoutError"));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timeoutId) clearTimeout(timeoutId);
      if (parentSignal) parentSignal.removeEventListener("abort", abortFromParent);
    },
  };
}

async function fetchWithTimeoutAndRetry(url, fetchOptions = {}, options = {}) {
  const retries = Number.isInteger(options.retries) ? options.retries : 1;
  const timeoutMs = options.timeoutMs || DEFAULT_CHAT_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs || 1200;
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const linked = createLinkedAbortSignal(fetchOptions.signal, timeoutMs);
    try {
      const response = await fetch(url, { ...fetchOptions, signal: linked.signal });
      linked.cleanup();
      if (response.status >= 500 && attempt < retries) {
        await sleep(retryDelayMs * (attempt + 1));
        continue;
      }
      return response;
    } catch (err) {
      linked.cleanup();
      if (fetchOptions.signal?.aborted || err.name === "AbortError") throw err;
      lastError = err;
      if (attempt >= retries) break;
      await sleep(retryDelayMs * (attempt + 1));
    }
  }

  throw lastError || new Error("Request failed after retry.");
}

async function readStreamChunkWithIdleTimeout(reader, idleTimeoutMs, signal) {
  if (signal?.aborted) throw new DOMException("The user aborted a request.", "AbortError");
  let timeoutId;
  let onAbort;
  const interruption = new Promise((_, reject) => {
    if (idleTimeoutMs > 0) {
      timeoutId = setTimeout(() => reject(new Error("The stream was idle for too long.")), idleTimeoutMs);
    }
    if (signal) {
      onAbort = () => reject(new DOMException("The user aborted a request.", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([reader.read(), interruption]);
  } finally {
    clearTimeout(timeoutId);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

// Cached hardware specs
let cachedSpecs = null;
let cachedBackendPort = null;
export const EXPECTED_SERVER_BUILD = "text-image-v1";

export const isLocalServerMode = () => {
  if (typeof window === "undefined") return false;
  return window.location.protocol === "http:" || window.location.protocol === "https:";
};

async function getBackendPort() {
  if (isLocalServerMode()) {
    try {
      const status = await getBackendStatus();
      const port = Number(status?.port);
      if (Number.isInteger(port) && port > 0) {
        cachedBackendPort = port;
        return port;
      }
    } catch (_) {}
  }
  if (cachedBackendPort) return cachedBackendPort;
  return 8080;
}

async function getBackendBaseUrl() {
  if (!isTauri() && isLocalServerMode()) {
    return "";
  }
  return `http://127.0.0.1:${await getBackendPort()}`;
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  return `${(value / (1024 ** idx)).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function normalizeModel(model) {
  if (typeof model === "string") {
    return { filename: model, sizeBytes: 0, size: "Unknown" };
  }
  return {
    filename: model?.filename || model?.name || "",
    name: model?.name || model?.filename || "",
    sizeBytes: Number(model?.sizeBytes || 0),
    size: model?.size || (model?.sizeBytes ? formatBytes(model.sizeBytes) : "Unknown"),
    format: model?.format || "Local Weights File",
    backendType: model?.backendType || "",
    resolution: model?.resolution || "",
    isProjector: Boolean(model?.isProjector),
    // The server checks every GGUF's header: a file whose metadata promises
    // blocks it does not hold cannot load, and saying so in the list is better
    // than saying it 0.3 s into a load.
    integrity: model?.integrity && typeof model.integrity === "object" ? model.integrity : null,
    // What this machine's backend has already proved it cannot load. A warning,
    // not a veto: the record is retired the moment the binary changes or the
    // model loads, so the row must not refuse the attempt.
    backendLimit: model?.backendLimit && typeof model.backendLimit === "object" ? model.backendLimit : null,
    // A model that is a set of files: which companions it has, and which it still
    // needs. The server folds the parts into one row, so this is how the row can
    // say "needs 2 more files" before a load is attempted.
    modelSet: model?.modelSet && typeof model.modelSet === "object" ? model.modelSet : null,
    setFileCount: Number(model?.setFileCount) || 0,
  };
}

async function readJsonResponse(res, fallbackMessage = "The local server returned an invalid response.") {
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text || "{}");
  } catch (_) {
    const looksLikeHtml = text.trim().startsWith("<!doctype") || text.trim().startsWith("<html");
    throw new Error(looksLikeHtml ? "The local server is serving an older frontend/API. Restart the image generator." : fallbackMessage);
  }

  if (!res.ok || data.ok === false) {
    if (data.error === "Unknown API endpoint") {
      throw new Error("Restart the image generator so the local server loads the latest API.");
    }
    throw new Error(data.error || `Request failed (HTTP ${res.status})`);
  }
  return data;
}


function clampReferenceNumber(value, min, max, fallback = min) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeReferenceMode() {
  return "Appearance Lock";
}

function buildReferencePromptBoost(references = [], settings = {}) {
  const activeRefs = (Array.isArray(references) ? references : [])
    .filter((item) => item && item.enabled !== false)
    .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || Number(b.weight || 0) - Number(a.weight || 0));

  if (activeRefs.length === 0) {
    return { promptSuffix: "", negativeSuffix: "", primaryRole: "", strength: 0 };
  }

  const globalStrength = clampReferenceNumber(settings.strength, 0, 1.5, 1.35);
  const similarityBoost = clampReferenceNumber(settings.similarityBoost, 0, 1, 1);
  const primary = activeRefs[0];
  const keep = [];
  if (settings.faceLock !== false) keep.push("same face structure, facial proportions, expression, eye shape and recognizable identity");
  if (settings.hairLock !== false) keep.push("same hairstyle, hair volume, hairline and hair color");
  if (settings.clothingLock !== false) keep.push("same clothing style, silhouette, color placement and visible outfit details");
  if (settings.bodyLock !== false) keep.push("same body proportions, age impression, pose cues and overall subject shape");

  const roleList = activeRefs.slice(0, 10).map((item, index) => {
    const weight = clampReferenceNumber(item.weight, 0, 2, index === 0 ? 1.35 : 1).toFixed(2);
    const tag = item.pinned ? "primary" : `reference ${index + 1}`;
    return `${tag} weight ${weight}${item.influence ? ` ${item.influence}` : ""}`;
  }).join("; ");

  const promptParts = [
    `Use the uploaded reference images in one unified Appearance Lock mode (${roleList}).`,
    `Prioritize likeness over creative variation. Preserve ${keep.join("; ")}.`,
    "Do not change the character identity, do not redesign the face, do not change hairstyle or clothing unless the user explicitly asks.",
    "Treat the pinned/strongest reference as the main subject identity and use the other references only to reinforce consistency.",
  ];

  const negative = [
    "different person",
    "changed identity",
    "different face",
    "different eye shape",
    "different nose",
    "different hairstyle",
    "different clothes",
    "changed age",
    "wrong body proportions",
    "unrecognizable subject",
    "ignoring reference image",
    "inconsistent character details",
  ];

  return {
    promptSuffix: promptParts.join(" "),
    negativeSuffix: negative.join(", "),
    primaryRole: primary?.role || "Appearance",
    strength: Math.min(1.5, Math.max(0.15, globalStrength * (0.85 + similarityBoost * 0.45))),
  };
}

export async function getHealth() {
  try {
    const res = await fetch("/api/health");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Health request failed (HTTP ${res.status})`);
    return {
      ...data,
      stale: data.build !== EXPECTED_SERVER_BUILD,
    };
  } catch (err) {
    return {
      ok: false,
      stale: true,
      build: "unknown",
      issues: [err.message || "Could not reach the local server."],
      checks: [],
      ports: {},
    };
  }
}

export async function getDiagnostics() {
  const res = await fetch("/api/diagnostics");
  return await readJsonResponse(res, "The local server returned invalid diagnostics.");
}

export async function getCleanupCandidates() {
  const res = await fetch("/api/cleanup-candidates");
  const data = await readJsonResponse(res, "The local server returned invalid cleanup data.");
  return data.candidates || [];
}

export async function cleanupCandidates(ids) {
  const res = await fetch("/api/cleanup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
  return await readJsonResponse(res, "The local server returned invalid cleanup data.");
}

// Get CPU and GPU specifications
export async function getHardwareSpecs() {
  if (cachedSpecs) return cachedSpecs;

  if (isTauri()) {
    try {
      cachedSpecs = await invoke("get_hardware_specs");
      return cachedSpecs;
    } catch (e) {
      console.warn("Failed to get hardware specs via Tauri, using fallback:", e);
    }
  }

  if (isLocalServerMode()) {
    try {
      const res = await fetch("/api/hardware-specs");
      if (res.ok) {
        cachedSpecs = await res.json();
        return cachedSpecs;
      }
    } catch (e) {
      console.warn("Failed to get hardware specs from local server:", e);
    }
  }

  // Static preview fallback. Do not invent host hardware.
  cachedSpecs = {
    os_name: "Unavailable",
    cpu_name: "Unavailable",
    cpu_cores_physical: 4,
    cpu_cores_logical: 4,
    ram_total_gb: 0,
    gpu_name: "Unavailable",
  };
  return cachedSpecs;
}

// Get CPU/RAM/VRAM real-time utilization
export async function getTelemetry() {
  if (isTauri()) {
    try {
      const stats = await invoke("get_telemetry");
      return stats;
    } catch (e) {
      // Ignore and use fallback
    }
  }

  if (isLocalServerMode()) {
    try {
      const res = await fetch("/api/telemetry");
      if (res.ok) {
        return await res.json();
      }
    } catch (_) {}
  }

  return {
    cpu_usage: 0,
    ram_used_gb: 0,
    ram_total_gb: 0,
    gpu_name: "Unavailable",
    vram_used_gb: 0,
    vram_total_gb: 0,
  };
}

export async function getBackendOptions() {
  if (isLocalServerMode()) {
    try {
      const res = await fetch("/api/backend-options");
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {
      console.warn("Failed to get backend options from local server:", e);
    }
  }

  return {
    options: [{ id: "cpu", label: "CPU", available: true }],
    cudaAvailable: false,
    vulkanAvailable: false,
    defaultBackendType: "cpu",
  };
}

export async function downloadBackend(backendId) {
  const res = await fetch("/api/download-backend", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ backend_id: backendId }),
  });
  return await readJsonResponse(res, "The local server returned an invalid backend download response.");
}

// Get list of model files on the USB
export async function listLocalModels() {
  if (isTauri()) {
    try {
      return await invoke("list_local_models");
    } catch (e) {
      console.warn("Failed to list local models via Tauri:", e);
    }
  }

  if (isLocalServerMode()) {
    return await listModelsFromDisk();
  }

  // Static preview fallback: show only models the user imported in this browser.
  let saved = localStorage.getItem("imported-models");
  if (saved === null) {
    localStorage.setItem("imported-models", JSON.stringify([]));
    saved = "[]";
  }
  const imported = JSON.parse(saved);
  return imported.map(normalizeModel);
}

// Start (or restart) backend stable-diffusion.cpp server with correct CLI flags
// In web/portable mode this calls serve.cjs management API which restarts the
// sd-vulkan.exe process with --steps, --cfg-scale, --sampling-method flags.
export async function startServer(modelPath, constraints) {
  const backendPort = await getBackendPort();
  if (isTauri()) {
    const launchParams = {
      model_path: modelPath,
      port: backendPort,
      use_gpu: constraints.useGpu !== false,
      backend_type: constraints.backendType || (constraints.useGpu === false ? "cpu" : "auto"),
      threads: constraints.threads || 8,
    };
    return await invoke("start_server", { params: launchParams });
  }

  // Web/portable mode — call serve.cjs management API
  const backendType = constraints.backendType || (constraints.useGpu === false ? "cpu" : "auto");
  const modelName = modelPath ? modelPath.split(/[\\/]/).pop() : null;
  const isOpenVinoBackend = backendType === "openvino-npu";
  const requestModel = isOpenVinoBackend && /\.(safetensors|ckpt|gguf)$/i.test(modelName || "")
    ? null
    : modelName;
  try {
    const res = await fetch("/api/restart-backend", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model:    requestModel,
        steps:    constraints.steps    || 20,
        cfgScale: constraints.cfgScale || 7.0,
        sampler:  constraints.sampler  || "euler_a",
        threads:  constraints.threads  || 8,
        use_gpu:  constraints.useGpu !== false,
        backend_type: backendType,
        width: constraints.width || 512,
        height: constraints.height || 512,
        vae_tiling: constraints.vaeTiling !== false,
        vae_on_cpu: constraints.vaeOnCpu === true,
        flash_attn: constraints.useFlashAttn !== false,
      }),
    });
    const text = await res.text();
    const data = JSON.parse(text || "{}");
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Backend restart failed (HTTP ${res.status})`);
    }
    if (Number.isInteger(Number(data.port)) && Number(data.port) > 0) {
      cachedBackendPort = Number(data.port);
    }
    console.log("Backend restart:", data.message);
    return data.message;
  } catch (e) {
    console.warn("Could not reach management API:", e.message);
    if (isLocalServerMode()) {
      throw e;
    }
    return "Backend management unavailable";
  }
}

// Stop backend server
export async function stopServer() {
  if (isTauri()) {
    return await invoke("stop_server");
  }
  try {
    await fetch("/api/stop-backend", { method: "POST" });
  } catch (_) {}
  return "Backend stopped";
}

// Get current backend status and active settings
export async function getBackendStatus() {
  try {
    const r = await fetch("/api/backend-status");
    return await r.json();
  } catch (_) {
    return { ready: false, settings: {} };
  }
}

export async function getLlmStatus() {
  try {
    const res = await fetch("/api/llm/status");
    return await readJsonResponse(res, "The local server returned invalid text backend status.");
  } catch (err) {
    return { ready: false, running: false, backendInstalled: false, error: err.message, settings: {} };
  }
}

// Where the temporary copy of a model is, and how far a copy in flight has got.
// The cache is what turns a slow external-disk load into a few seconds, so the
// card that offers the copy needs to be able to watch it.
export async function getModelCacheStatus(useInternalDisk = false) {
  try {
    const res = await fetch("/api/model-cache/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ useInternalDisk }),
    });
    return await readJsonResponse(res, "The local server returned invalid cache status.");
  } catch (err) {
    return { ok: false, error: err.message, result: { plans: [], copy: null } };
  }
}

export async function primeModelCache(model, { scope = "text", useInternalDisk = true } = {}) {
  const res = await fetch("/api/model-cache/prime", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, scope, useInternalDisk }),
  });
  return await readJsonResponse(res, "The local server returned an invalid answer to the copy request.");
}

// "How long will loading this take?" answered while the user is still deciding.
// The backend measures the volume the model will be read from, so the number is
// the same one the load prints — not an estimate of an estimate.
export async function getLlmLoadOutlook(model) {
  try {
    const res = await fetch(`/api/llm/load-outlook?model=${encodeURIComponent(model || "")}`);
    return await readJsonResponse(res, "The local server returned invalid model load timing.");
  } catch (err) {
    return { ok: false, error: err.message, outlook: null };
  }
}

export async function getLlmBackends(refresh = false) {
  const res = await fetch(`/api/llm/backends${refresh ? "?refresh=1" : ""}`);
  return await readJsonResponse(res, "The local server returned invalid text backend data.");
}

export async function getLlmStats() {
  const res = await fetch("/api/llm/stats");
  return await readJsonResponse(res, "The local server returned invalid text runtime stats.");
}

export async function benchmarkLlm(model, options = {}) {
  const res = await fetch("/api/llm/benchmark", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      backends: options.backends,
      includeCpu: options.includeCpu,
      prompt: options.prompt,
      contextSize: options.contextSize,
      gpuLayers: options.gpuLayers,
    }),
  });
  return await readJsonResponse(res, "The local server returned invalid benchmark data.");
}

export async function listLlmModels() {
  const res = await fetch("/api/llm/models");
  const data = await readJsonResponse(res, "The local server returned invalid text model data.");
  return (data.models || []).map(normalizeModel);
}

// ── Text Model Arena ────────────────────────────────────────────────────────
// Several chat models answer the same prompt at the same time and the best
// answer is selected automatically. See scripts/server/text-model-pool.cjs.

export async function getModelArenaPolicy() {
  const res = await fetch("/api/llm/arena/policy");
  const data = await readJsonResponse(res, "The local server returned invalid arena settings.");
  return data.policy || {};
}

export async function updateModelArenaPolicy(patch = {}) {
  const res = await fetch("/api/llm/arena/policy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const data = await readJsonResponse(res, "The local server could not save the arena settings.");
  return data.policy || {};
}

export async function getModelArenaStatus() {
  const res = await fetch("/api/llm/arena/status");
  return await readJsonResponse(res, "The local server returned invalid arena status.");
}

export async function loadModelArenaModels(modelIds, options = {}) {
  const res = await fetch("/api/llm/arena/load", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelIds, options }),
  });
  return await readJsonResponse(res, "The local server could not load the arena models.");
}

export async function unloadModelArenaModel(modelId) {
  const res = await fetch("/api/llm/arena/unload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelId }),
  });
  return await readJsonResponse(res, "The local server could not unload the arena model.");
}

export async function unloadAllModelArenaModels() {
  const res = await fetch("/api/llm/arena/unload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ all: true }),
  });
  return await readJsonResponse(res, "The local server could not unload the arena models.");
}

export async function stopModelArenaGeneration(conversationId) {
  const res = await fetch("/api/llm/arena/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId }),
  });
  return await readJsonResponse(res, "The local server could not stop the arena round.");
}

export async function submitModelArenaChoice({ modelId, chosen = false, rating = null }) {
  const res = await fetch("/api/llm/arena/select", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelId, chosen, rating }),
  });
  return await readJsonResponse(res, "The local server could not save the arena choice.");
}

/**
 * Streams one arena round and forwards every server-sent event to onEvent.
 * Events: arena-start, arena-ready, model-start, model-delta, model-complete,
 * model-error, model-stopped, judging-start, judging-complete, arena-complete, error.
 */
export async function streamModelArena({ modelIds, messages, conversationId, options = {}, signal, onEvent }) {
  const response = await fetch("/api/llm/arena/generate-stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelIds, messages, conversationId, options }),
    signal,
  });

  if (!response.ok) {
    const text = await response.text();
    let message = `Arena request failed (HTTP ${response.status}).`;
    try {
      message = JSON.parse(text || "{}").error || message;
    } catch (_) {}
    throw new Error(message);
  }
  if (!response.body) throw new Error("Streaming is not supported by this browser.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  while (true) {
    const result = await reader.read();
    if (result.done) break;
    buffer += decoder.decode(result.value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() || "";
    for (const frame of frames) {
      const lines = frame.split(/\r?\n/);
      let eventName = "message";
      let dataText = "";
      for (const line of lines) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        if (line.startsWith("data:")) dataText += line.slice(5).trim();
      }
      if (!dataText) continue;
      try {
        onEvent?.(eventName, JSON.parse(dataText));
      } catch (_) {}
    }
  }
}

export async function listLlmConversations() {
  const res = await fetch("/api/llm/conversations");
  const data = await readJsonResponse(res, "The local server returned invalid chat history.");
  return data.conversations || [];
}

export async function appendChatHistory({ conversationId, userText, assistantText, model }) {
  const res = await fetch("/api/chat/history/append", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId, userText, assistantText, model }),
  });
  return await readJsonResponse(res, "Could not archive this turn.");
}

export async function searchChatHistory({ conversationId, query, maxSlices }) {
  const res = await fetch("/api/chat/history/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId, query, maxSlices }),
  });
  return await readJsonResponse(res, "Could not search the chat archive.");
}

export async function readChatHistoryReference({ conversationId, message, maxSlices }) {
  const res = await fetch("/api/chat/history/reference", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId, message, maxSlices }),
  });
  return await readJsonResponse(res, "Could not read the chat archive.");
}

export async function getChatHistoryStatus({ conversationId }) {
  const res = await fetch("/api/chat/history/status", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId }),
  });
  return await readJsonResponse(res, "Could not read the archive status.");
}

export async function archiveChatMarkdown({ id, title, markdown }) {
  const res = await fetch("/api/llm/archive-markdown", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, title, markdown }),
  });
  return await readJsonResponse(res, "Could not archive chat markdown.");
}

export async function saveLlmConversation(conversation) {
  const res = await fetch("/api/llm/save-conversation", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversation }),
  });
  const data = await readJsonResponse(res, "The local server returned an invalid chat save response.");
  return data.conversation;
}

export async function deleteLlmConversation(id) {
  const res = await fetch("/api/llm/delete-conversation", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
  return await readJsonResponse(res, "The local server returned an invalid chat delete response.");
}

/**
 * The live half of the AI Library: what exists on Hugging Face right now.
 *
 * Returns `{ ok, models, error }` and never throws — an offline machine should
 * leave the bundled list on screen, not raise an error at the user. The server
 * caches the answer for hours, so calling this on tab open is cheap.
 */
export async function getModelLibraryFeed(category = "image") {
  try {
    const res = await fetch(`/api/model-library/feed?category=${encodeURIComponent(category)}`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return { ok: false, models: [], error: body?.error || `HTTP ${res.status}` };
    }
    const data = await res.json();
    return {
      ok: data?.ok === true,
      models: Array.isArray(data?.models) ? data.models : [],
      error: data?.ok === true ? "" : String(data?.error || "The live model list is unavailable."),
    };
  } catch (error) {
    return { ok: false, models: [], error: error?.message || "Could not reach the local server." };
  }
}

export async function searchHuggingFaceModels(query = "", filters = [], page = 1) {
  const params = new URLSearchParams();
  if (query.trim()) params.set("query", query.trim());
  if (filters.length > 0) params.set("filters", filters.join(","));
  params.set("page", String(page));
  const res = await fetch(`/api/huggingface/models?${params.toString()}`);
  const data = await readJsonResponse(res, "Hugging Face model search returned invalid data.");
  return {
    models: Array.isArray(data.models) ? data.models : [],
    source: data.source || "huggingface",
    warning: data.warning || "",
    page: Number(data.page || page),
    hasMore: Boolean(data.hasMore),
  };
}

export async function startLlm(model, options = {}) {
  const res = await fetch("/api/llm/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      threads: options.threads,
      contextSize: options.contextSize,
      gpuLayers: options.gpuLayers,
      enableThinking: options.enableThinking,
      flashAttn: options.flashAttn,
      cacheTypeK: options.cacheTypeK,
      cacheTypeV: options.cacheTypeV,
      mlock: options.mlock,
      mmap: options.mmap,
      cachePrompt: options.cachePrompt,
      defragThold: options.defragThold,
      batchSize: options.batchSize,
      ubatchSize: options.ubatchSize,
      performanceProfile: options.performanceProfile,
      preferredBackend: options.preferredBackend,
    }),
  });
  return await readJsonResponse(res, "The local server returned an invalid text backend response.");
}

/**
 * The two model slots. Chat answers conversation, Work drives a coding agent;
 * each keeps its own GGUF, window and sampling so one job never degrades the
 * other. Only one of them is resident at a time (see text-profiles.cjs).
 */
export async function getTextProfiles() {
  const res = await fetch("/api/text-profiles");
  return await readJsonResponse(res, "The local server returned an invalid model-slot response.");
}

export async function saveTextProfile(profile, options = {}) {
  const res = await fetch("/api/text-profiles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...options, profile }),
  });
  return await readJsonResponse(res, "The local server returned an invalid model-slot response.");
}

/**
 * The Code AI tab: every free coding model in the verified catalog, ranked for
 * this machine (weights + a KV cache big enough for an agent's prompt), with the
 * download it would take and whether that file is already here.
 */
export async function getCodingModels() {
  const res = await fetch("/api/coding-models");
  return await readJsonResponse(res, "The local server returned an invalid coding model catalog.");
}

export async function activateTextProfile(profile) {
  const res = await fetch("/api/text-profiles/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ profile }),
  });
  return await readJsonResponse(res, "The local server returned an invalid model-slot response.");
}

export async function stopLlm() {
  const res = await fetch("/api/llm/stop", { method: "POST" });
  return await readJsonResponse(res, "The local server returned an invalid text backend response.");
}

function buildLlmResponseFormat(options = {}) {
  if (options.responseFormat) {
    return options.responseFormat;
  }

  if (
    !options.jsonSchema ||
    typeof options.jsonSchema !== "object" ||
    Array.isArray(options.jsonSchema)
  ) {
    return undefined;
  }

  return {
    type: "json_schema",
    json_schema: {
      name: normalizeLlmJsonSchemaName(
        options.jsonSchemaName ||
          options.jsonSchema.name ||
          options.jsonSchema.title
      ),
      schema: options.jsonSchema,
      strict: options.jsonSchemaStrict !== false,
    },
  };
}

function normalizeLlmJsonSchemaName(value) {
  const name = String(value || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);

  return name || "luke_json_output";
}

export async function chatWithLlm(messages, options = {}) {
  const res = await fetchWithTimeoutAndRetry("/api/llm/chat", {
    method: "POST",
    signal: options.signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages,
      assistantMode: options.assistantMode === "work" ? "work" : "chat",
      temperature: options.temperature,
      max_tokens: options.maxTokens,
      // New sampling parameters
      top_p: options.topP,
      top_k: options.topK,
      min_p: options.minP,
      repeat_penalty: options.repeatPenalty,
      frequency_penalty: options.frequencyPenalty,
      presence_penalty: options.presencePenalty,
      seed: options.seed,
      stop: options.stop,
      response_format: buildLlmResponseFormat(options),
      useWeb: options.useWeb === true,
      timeFilter: options.timeFilter || "any",
    }),
  });
  const data = await readJsonResponse(res, "The local text model returned an invalid response.");
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("The text model returned an empty response.");
  return {
    content,
    usage: data?.usage || null
  };
}

export async function streamChatWithLlm(messages, options = {}, onToken = () => {}) {
  const fetchOpts = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages,
      temperature: options.temperature,
      max_tokens: options.maxTokens,
      stream: true,
      // Both modes may borrow a free cloud brain; Settings > Online surfaces
      // decides whether Chat actually does. The mode lives in App state and
      // localStorage, so it has to travel with the request — nothing on the
      // server knows it otherwise.
      assistantMode: options.assistantMode === "work" ? "work" : "chat",
      // New sampling parameters
      top_p: options.topP,
      top_k: options.topK,
      min_p: options.minP,
      repeat_penalty: options.repeatPenalty,
      frequency_penalty: options.frequencyPenalty,
      presence_penalty: options.presencePenalty,
      seed: options.seed,
      stop: options.stop,
      response_format: buildLlmResponseFormat(options),
      useWeb: options.useWeb === true,
      timeFilter: options.timeFilter || "any",
      // Native function-calling (Path B): the chat agent's tool schemas.
      // Undefined values are dropped by JSON.stringify, so a plain chat sends
      // nothing and the server's response_format path is untouched.
      tools: options.tools,
      tool_choice: options.tool_choice,
    }),
  };
  if (options.signal) {
    fetchOpts.signal = options.signal;
  }
  let res;
  try {
    res = await fetchWithTimeoutAndRetry("/api/llm/chat", fetchOpts, {
      timeoutMs: options.timeoutMs || DEFAULT_CHAT_TIMEOUT_MS,
      retries: options.streamRetries ?? 1,
    });
  } catch (err) {
    if (options.allowNonStreamFallback !== false && !options.signal?.aborted) {
      const fallback = await chatWithLlm(messages, options);
      if (fallback?.content) {
        onToken(fallback.content, fallback.content, "", "");
        return {
          content: fallback.content,
          reasoningContent: "",
          usage: fallback.usage || null,
          timings: null,
          finishReason: "non_stream_fallback",
          webSources: [],
          toolCalls: [],
        };
      }
    }
    throw err;
  }

  if (!res.ok) {
    const data = await readJsonResponse(res, `Chat request failed (HTTP ${res.status}).`);
    throw new Error(data.error || `Chat request failed (HTTP ${res.status}).`);
  }
  if (!res.body) throw new Error("Streaming is not supported by this browser.");

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let content = "";
  let reasoningContent = "";
  let usage = null;
  let timings = null;
  let finishReason = null;
  let webSources = [];
  let toolCalls = [];

  const normalizeTextDelta = (value) => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      return value.map((item) => {
        if (typeof item === "string") return item;
        if (typeof item?.text === "string") return item.text;
        if (typeof item?.content === "string") return item.content;
        return "";
      }).join("");
    }
    if (value && typeof value === "object") {
      if (typeof value.text === "string") return value.text;
      if (typeof value.content === "string") return value.content;
    }
    return "";
  };

  /**
   * Merge streamed tool_call deltas into one call per index. llama-server
   * sends tool calls as incremental deltas: the id and function name arrive
   * once, the JSON arguments arrive in pieces. Reassemble by index.
   */
  const mergeToolCalls = (acc, deltas) => {
    if (!Array.isArray(deltas)) return acc;
    for (const delta of deltas) {
      if (!delta || typeof delta !== "object") continue;
      const idx = Number.isFinite(Number(delta.index)) ? Number(delta.index) : acc.length;
      const existing = acc[idx] || { id: "", type: "function", function: { name: "", arguments: "" } };
      if (typeof delta.id === "string" && delta.id) existing.id = delta.id;
      if (typeof delta.type === "string" && delta.type) existing.type = delta.type;
      if (delta.function?.name) existing.function.name = delta.function.name;
      if (typeof delta.function?.arguments === "string" && delta.function.arguments) {
        existing.function.arguments = (existing.function.arguments || "") + delta.function.arguments;
      }
      acc[idx] = existing;
    }
    return acc;
  };

  const consumeEvent = (eventText) => {
    try {
      const data = eventText
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n")
        .trim();
      if (!data || data === "[DONE]") return data === "[DONE]";

      const eventName = eventText
        .split(/\r?\n/)
        .find((line) => line.startsWith("event:"))
        ?.slice(6)
        .trim();
      const parsed = JSON.parse(data);
      if (eventName === "web_sources") {
        webSources = parsed.sources || [];
        return false;
      }
      const choice = parsed.choices?.[0];
      const token = normalizeTextDelta(
        choice?.delta?.content ??
        choice?.message?.content ??
        choice?.text ??
        parsed.content ??
        parsed.response
      );
      const reasoningToken = normalizeTextDelta(
        choice?.delta?.reasoning_content ??
        choice?.delta?.reasoning ??
        choice?.delta?.thinking ??
        choice?.message?.reasoning_content ??
        parsed.reasoning_content
      );
      if (choice?.finish_reason) finishReason = choice.finish_reason;

      // Native function-calling (Path B): collect structured tool calls the
      // model emitted, in addition to any prose content.
      if (Array.isArray(choice?.delta?.tool_calls)) toolCalls = mergeToolCalls(toolCalls, choice.delta.tool_calls);
      if (Array.isArray(choice?.message?.tool_calls)) toolCalls = mergeToolCalls(toolCalls, choice.message.tool_calls);

      if (token || reasoningToken) {
        content += token;
        reasoningContent += reasoningToken;
        onToken(token, content, reasoningToken, reasoningContent);
      }
      if (parsed.usage) usage = parsed.usage;
      if (parsed.timings) timings = parsed.timings;
      return false;
    } catch (err) {
      console.warn("Failed to parse EventStream JSON:", eventText, err);
      return false;
    }
  };

  let finished = false;
  let reachedEof = false;
  try {
    while (!finished) {
      let chunk;
      try {
        chunk = await readStreamChunkWithIdleTimeout(reader, options.streamIdleTimeoutMs || STREAM_IDLE_TIMEOUT_MS, options.signal);
      } catch (err) {
        if ((content || reasoningContent) && err.name !== "AbortError") {
          finishReason = "stream_idle_partial";
          break;
        }
        throw err;
      }
      const { done, value } = chunk;
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });

      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() || "";
      for (const eventText of events) {
        if (consumeEvent(eventText)) {
          finished = true;
          break;
        }
      }
      if (done) {
        reachedEof = true;
        break;
      }
    }

    if (!finished && reachedEof && buffer.trim()) finished = consumeEvent(buffer);
    // A connection that ends without a completion marker or finish reason may
    // have dropped mid-answer. Preserve the text but don't call it complete.
    if (reachedEof && !finished && !finishReason && (content || reasoningContent)) {
      finishReason = "stream_interrupted";
    }
  } finally {
    // Stop the underlying network request when abandoning a pending read.
    if (!reachedEof) reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (!content && !reasoningContent && toolCalls.length === 0) throw new Error("The text model returned an empty streamed response.");
  return { content, reasoningContent, usage, timings, finishReason, webSources, toolCalls };
}

export async function searchWeb(query, options = {}) {
  const res = await fetch("/api/web-search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query,
      timeFilter: options.timeFilter || "any",
      resultLimit: options.resultLimit,
      fetchLimit: options.fetchLimit,
    }),
  });
  return await readJsonResponse(res, "The local server returned an invalid web search response.");
}

export async function downloadLlmModel(url, filename = null, companion = null) {
  const res = await fetch("/api/llm/download-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url,
      filename,
      projectorUrl: companion?.url || "",
      projectorFilename: companion?.filename || "",
    }),
  });
  return await readJsonResponse(res, "The local server returned an invalid text download response.");
}

export async function importLlmModel(file, onProgress, signal) {
  return await uploadModelFileToEndpoint(file, "/api/llm/import-model", onProgress, signal);
}

export async function deleteLlmModel(filename) {
  const res = await fetch("/api/llm/delete-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename }),
  });
  return await readJsonResponse(res, "The local server returned an invalid text model delete response.");
}

export async function getSpeechStatus() {
  try {
    const res = await fetch("/api/speech/status");
    return await readJsonResponse(res, "The local server returned invalid speech backend status.");
  } catch (err) {
    return { ready: false, running: false, backendInstalled: false, error: err.message, settings: {} };
  }
}

export async function listSpeechModels() {
  const res = await fetch("/api/speech/models");
  const data = await readJsonResponse(res, "The local server returned invalid speech model data.");
  return data.models || [];
}

export async function startSpeech(model, options = {}) {
  const res = await fetch("/api/speech/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      language: options.language || "auto",
      threads: options.threads,
      backendPreference: options.backendPreference || "auto",
    }),
  });
  return await readJsonResponse(res, "The local server returned an invalid speech start response.");
}

export async function stopSpeech() {
  const res = await fetch("/api/speech/stop", { method: "POST" });
  return await readJsonResponse(res, "The local server returned an invalid speech stop response.");
}

export async function transcribeSpeech(fileOrBlob, options = {}) {
  const params = new URLSearchParams();
  if (options.model) params.set("model", options.model);
  if (options.language) params.set("language", options.language);
  if (options.filename) params.set("filename", options.filename);
  if (options.threads) params.set("threads", String(options.threads));
  if (options.backendPreference) params.set("backendPreference", options.backendPreference);
  if (options.translate) params.set("translate", "true");

  const res = await fetch(`/api/speech/transcribe?${params.toString()}`, {
    method: "POST",
    headers: { "Content-Type": "audio/wav" },
    body: fileOrBlob,
    signal: options.signal,
  });
  const data = await readJsonResponse(res, "The local server returned an invalid transcription response.");
  return data.transcription;
}

export async function downloadSpeechModel(modelIdOrUrl, filename = null) {
  const isUrl = /^https?:\/\//i.test(String(modelIdOrUrl || ""));
  const res = await fetch("/api/speech/download-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: isUrl ? "" : modelIdOrUrl,
      url: isUrl ? modelIdOrUrl : "",
      filename,
    }),
  });
  return await readJsonResponse(res, "The local server returned an invalid speech download response.");
}

export async function importSpeechModel(file, onProgress, signal) {
  return await uploadModelFileToEndpoint(file, "/api/speech/import-model", onProgress, signal);
}

export async function deleteSpeechModel(filename) {
  const res = await fetch("/api/speech/delete-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename }),
  });
  return await readJsonResponse(res, "The local server returned an invalid speech model delete response.");
}

export async function listSpeechTranscriptions() {
  const res = await fetch("/api/speech/transcriptions");
  const data = await readJsonResponse(res, "The local server returned invalid transcription history.");
  return data.transcriptions || [];
}

export async function deleteSpeechTranscription(filename) {
  const res = await fetch("/api/speech/delete-transcription", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename }),
  });
  return await readJsonResponse(res, "The local server returned an invalid speech transcription delete response.");
}

export async function getTtsStatus() {
  try {
    const res = await fetch("/api/tts/status");
    return await readJsonResponse(res, "The local server returned invalid TTS runtime status.");
  } catch (err) {
    return { ready: false, running: false, runtimeInstalled: false, error: err.message, settings: {}, voices: [] };
  }
}

export async function listTtsModels() {
  const res = await fetch("/api/tts/models");
  const data = await readJsonResponse(res, "The local server returned invalid TTS model data.");
  return data.models || [];
}

export async function startTts(model, options = {}) {
  const res = await fetch("/api/tts/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      voice: options.voice,
      speed: options.speed,
    }),
  });
  return await readJsonResponse(res, "The local server returned an invalid TTS start response.");
}

export async function stopTts() {
  const res = await fetch("/api/tts/stop", { method: "POST" });
  return await readJsonResponse(res, "The local server returned an invalid TTS stop response.");
}

export async function speakTts(text, options = {}) {
  const res = await fetch("/api/tts/speak", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text,
      model: options.model,
      voice: options.voice,
      speed: options.speed,
    }),
    signal: options.signal,
  });
  const data = await readJsonResponse(res, "The local server returned an invalid TTS response.");
  return data.output;
}

export async function speakSystemTts(text, options = {}) {
  const res = await fetch("/api/tts/system-speak", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text,
      voice: options.voice,
      speed: options.speed,
    }),
    signal: options.signal,
  });
  const data = await readJsonResponse(res, "The local server returned an invalid system voice TTS response.");
  return data.output;
}

export async function downloadTtsModel(modelIdOrUrl, filename = null) {
  const res = await fetch("/api/tts/download-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: modelIdOrUrl,
      filename,
    }),
  });
  return await readJsonResponse(res, "The local server returned an invalid TTS download response.");
}

export async function importTtsModel(file, onProgress, signal) {
  return await uploadModelFileToEndpoint(file, "/api/tts/import-model", onProgress, signal);
}

export async function deleteTtsModel(filename) {
  const res = await fetch("/api/tts/delete-model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename }),
  });
  return await readJsonResponse(res, "The local server returned an invalid TTS model delete response.");
}

export async function listTtsOutputs() {
  const res = await fetch("/api/tts/outputs");
  const data = await readJsonResponse(res, "The local server returned invalid TTS output history.");
  return data.outputs || [];
}

export async function deleteTtsOutput(filename) {
  const res = await fetch("/api/tts/delete-output", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename }),
  });
  return await readJsonResponse(res, "The local server returned an invalid TTS output delete response.");
}

export async function getLlmRecommendations(useCase = "chat", limit = 10) {
  try {
    const res = await fetch(`/api/llm/recommend?useCase=${encodeURIComponent(useCase)}&limit=${limit}`);
    const data = await res.json();
    if (!res.ok || !data.ok) return null;
    return data.recommendations;
  } catch (_) {
    return null;
  }
}

export async function listGeneratedOutputs() {
  try {
    const res = await fetch("/api/outputs");
    const data = await res.json();
    return data.outputs || [];
  } catch (_) {
    return [];
  }
}

export async function saveGeneratedOutput(image, metadata) {
  const res = await fetch("/api/save-output", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image, metadata }),
  });
  const data = await readJsonResponse(res, "The local server returned an invalid save response.");
  return data.output;
}

export async function deleteGeneratedOutputs(outputs) {
  const res = await fetch("/api/delete-outputs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ outputs }),
  });
  return await readJsonResponse(res, "The local server returned an invalid delete response.");
}

// List model files from the models folder (via management API in web mode)
export async function listModelsFromDisk() {
  try {
    const [modelRes, openvino] = await Promise.all([
      fetch("/api/models"),
      listOpenVinoModels().catch(() => ({ supported: false, models: [] })),
    ]);
    const data = await modelRes.json();
    const normalModels = (data.models || []).map(normalizeModel);
    const openvinoModels = openvino.supported
      ? (openvino.models || []).filter((model) => model.installed).map((model) => normalizeModel({
          filename: model.id,
          name: model.name,
          sizeBytes: model.sizeBytes,
          size: model.size,
          format: "OpenVINO",
          backendType: "openvino-npu",
          resolution: model.resolution,
        }))
      : [];
    return [...normalModels, ...openvinoModels];
  } catch (_) {
    return [];
  }
}

export async function listOpenVinoModels() {
  const res = await fetch("/api/openvino-models");
  return await readJsonResponse(res, "The local server returned invalid OpenVINO model data.");
}

// How many steps an img2img request really needs.
//
// The bundled stable-diffusion backend trims the schedule with denoising_strength
// instead of lengthening it, so a request of 20 steps at denoise 0.38 only samples
// 7 — the scene keeps the init photo's structure and the prompt hardly shows. The
// shared rule (scripts/server/img2img-steps.cjs) inflates the number on the wire so
// the trim lands back on the steps the user asked for. txt2img is untouched.
//
// Exported so the Generator can size its progress estimate with the same numbers
// that generateImage will send.
// The window planImageSteps clamps denoiseGuidance to. Re-exported from the
// step rule that consumes it (scripts/server/img2img-steps.cjs) rather than
// defined here, so the control that sets it cannot drift from the request that
// sends it: the Generator's slider stopped at 0.85 while the wire stopped at
// 0.75, so the top two stops did nothing and the number on screen was not the
// number sent. Three controls set this number; each used to keep its own copy.
export { DENOISE_GUIDANCE_MIN, DENOISE_GUIDANCE_MAX, DEFAULT_IMG2IMG_DENOISE };

// The window the context size is clamped to, and the number to fall back to
// when the server does not publish it. Exported so the two controls that set
// the same setting — the Model settings slider and the Model Manager's
// context-window card — cannot drift from each other or from the request that
// sends it. The fallback is for an older server, not a bound: the server's
// LLM_CONTEXT_CEILING defaults to 20000 but LUKE_LLM_MAX_CONTEXT raises it to
// 262144, and both controls used to hard-code the default.
export const CONTEXT_CEILING_FALLBACK = 20000;

export function readContextCeiling(status) {
  const max = Number(status?.contextCeiling);
  if (!Number.isFinite(max) || max < 512) return CONTEXT_CEILING_FALLBACK;
  return Math.floor(max);
}

// The ceiling on how many tokens one chat answer may ask for. doLlmChat
// clamps every request to this number, and the server publishes it on
// /api/llm/status as maxAnswerTokens. The two controls that offer a
// max-tokens value — the Settings slider and the Workflow Builder's
// chat-node input — read it from here so they cannot drift from the request.
// The fallback is for an older server, not a bound.
export const MAX_ANSWER_TOKENS_FALLBACK = 4096;

export function readMaxAnswerTokens(status) {
  const max = Number(status?.maxAnswerTokens);
  if (!Number.isFinite(max) || max < 32) return MAX_ANSWER_TOKENS_FALLBACK;
  return Math.floor(max);
}

export function planImageSteps(constraints = {}, referenceSettings = {}, hasInitImage = false) {
  const steps = constraints.steps || 20;
  if (!hasInitImage) return planImg2ImgSteps(steps, 1); // nothing trims a txt2img run
  const raw = Number(referenceSettings.denoiseGuidance ?? constraints.denoisingStrength ?? DEFAULT_IMG2IMG_DENOISE);
  // A value that is not a number falls back to the default instead of NaN.
  const denoise = Number.isFinite(raw)
    ? Math.min(DENOISE_GUIDANCE_MAX, Math.max(DENOISE_GUIDANCE_MIN, raw))
    : DEFAULT_IMG2IMG_DENOISE;
  return planImg2ImgSteps(steps, denoise);
}

// Generate image (T2I / I2I)
// Handles API calls to sd-server. If the server is unreachable or returns an error,
// we surface that error to the UI instead of silently returning a fake placeholder.
export async function generateImage(prompt, negativePrompt, constraints, activeModelName, inputImageBase64, onProgress, signal, referenceImages = [], referenceSettings = {}) {
  console.log("Initiating image generation:", { prompt, negativePrompt, constraints, activeModelName });
  const startTime = Date.now();

  const referenceBoost = buildReferencePromptBoost(referenceImages, referenceSettings);
  const effectivePrompt = referenceBoost.promptSuffix ? `${prompt}\n\nReference guidance: ${referenceBoost.promptSuffix}` : prompt;
  const effectiveNegativePrompt = [negativePrompt || "", referenceBoost.negativeSuffix].filter(Boolean).join(", ");

  // When an init image is present, one plan settles the whole request: the
  // denoise it carries and the steps it needs so the backend's SDEdit trim still
  // leaves the number the user asked for (see planImageSteps).
  const img2imgPlan = inputImageBase64 ? planImageSteps(constraints, referenceSettings, true) : null;

  // Prepare payload based on standard stable-diffusion.cpp REST endpoint schemas
  const payload = {
    prompt: effectivePrompt,
    negative_prompt: effectiveNegativePrompt,
    width: constraints.width || 512,
    height: constraints.height || 512,
    steps: constraints.steps || 20,
    cfg_scale: constraints.cfgScale || 7.0,
    // Passed through as-is: -1 means "the backend picks", and the seed it picks
    // is reported back on the response. Resolving it here recorded a number in
    // the metadata that no image was made from, so "reuse this seed" reproduced
    // a different picture.
    seed: Number.isFinite(Number(constraints.seed)) ? Number(constraints.seed) : -1,
    sampler: constraints.sampler || "euler_a",
    image: inputImageBase64 || null, // Image to image source (base64)
    denoising_strength: img2imgPlan ? img2imgPlan.strength : (constraints.denoisingStrength || 0.7),
    reference_images: referenceImages,
    reference_settings: referenceSettings,
  };

  if (constraints.backendType === "openvino-npu") {
    if (inputImageBase64) {
      throw new Error("OpenVINO NPU test mode currently supports text-to-image only.");
    }
    const response = await fetch("/api/openvino-generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({
        prompt: payload.prompt,
        negative_prompt: payload.negative_prompt,
        steps: payload.steps,
        cfg_scale: payload.cfg_scale,
        seed: payload.seed,
        width: payload.width,
        height: payload.height,
      }),
    });
    const data = await readJsonResponse(response, "The local server returned an invalid OpenVINO generation response.");
    const imgB64 = data?.data?.[0]?.b64_json;
    if (!imgB64) throw new Error("OpenVINO generation did not return an image.");
    const normalizedB64 = String(imgB64).replace(/^data:[^;]+;base64,/, "");
    const header = atob(normalizedB64.slice(0, 24));
    const isPng = header.charCodeAt(0) === 0x89 && header.slice(1, 4) === "PNG";
    const isJpeg = header.charCodeAt(0) === 0xff && header.charCodeAt(1) === 0xd8 && header.charCodeAt(2) === 0xff;
    const isWebp = header.slice(0, 4) === "RIFF" && header.slice(8, 12) === "WEBP";
    if (!isPng && !isJpeg && !isWebp) {
      throw new Error("OpenVINO generation returned an invalid image payload instead of a real PNG/JPEG/WebP.");
    }
    const durationSec = Number(data.duration_sec) || parseFloat(((Date.now() - startTime) / 1000).toFixed(1));
    return {
      image: `data:image/png;base64,${normalizedB64}`,
      seed: data.data?.[0]?.seed ?? payload.seed,
      duration_sec: durationSec,
    };
  }

  const baseUrl = await getBackendBaseUrl();


  // ── Which endpoint ───────────────────────────────────────────────────────
  //
  // img2img uses /sdapi/v1/img2img, txt2img uses /sdapi/v1/txt2img.
  //
  // It used to be /v1/images/generations for txt2img, and that was the single
  // most expensive bug in this workspace: the OpenAI-compatibility endpoint in
  // the pinned backend (master-685-19bdfe2, examples/server/routes_openai.cpp,
  // build_openai_generation_request) reads only prompt, n, size, output_format
  // and output_compression, then starts from *runtime.default_gen_params. So
  // steps, cfg_scale, seed, sample_method and negative_prompt in our body were
  // silently ignored — the process's launch flags decided them.
  //
  // /sdapi/v1/txt2img reads every one of them (routes_sdapi.cpp,
  // build_sdapi_img_gen_request), plus scheduler, clip_skip and a high-res fix
  // pass. Sending the same fields to an endpoint that reads them is the fix;
  // nothing about the numbers changed to make this work.
  const isImg2Img = !!payload.image;
  // What the request carries as `steps`, and what the backend will sample out of
  // it. For txt2img `sent` is the number the user set.
  const img2imgSteps = img2imgPlan || planImg2ImgSteps(payload.steps, 1);
  if (img2imgSteps.scaled) {
    console.log(
      `img2img step scaling: ${img2imgSteps.steps} real steps at denoise ${img2imgSteps.strength} → ` +
      `sending steps=${img2imgSteps.sent}${img2imgSteps.capped ? " (capped; expect a shorter run)" : ""}`
    );
  }
  let endpoint = `${baseUrl}/sdapi/v1/txt2img`;

  // The quality shape the user chose (family defaults, hardware clamp, hires
  // pass, clip skip). resolveImagePlan is the same function the Generator uses
  // to preview these numbers, so the two cannot disagree.
  const plan = resolveImagePlan(constraints, activeModelName);

  // `-1` means "pick one for me", and the sdapi route does not echo back the
  // seed it picked: routes_sdapi.cpp sets out["parameters"] = the request body it
  // received and out["info"] = "", while the engine resolves -1 inside
  // resolve_seed() after the handler has already serialised. So a run with -1
  // came back labelled -1, and "Reuse this seed" re-sent -1 and produced a
  // different picture — the exact button that exists to make a result
  // reproducible.
  //
  // The choice is therefore made here, where it can be reported, and the number
  // the user sees is the number the request carried.
  const requestedSeed = Number.isFinite(Number(payload.seed)) ? Math.round(Number(payload.seed)) : -1;
  const effectiveSeed = requestedSeed >= 0
    ? requestedSeed
    : Math.floor(Math.random() * 4294967296); // unsigned 32-bit, like the engine's

  let genBody = buildTxt2ImgBody(plan, {
    prompt: payload.prompt,
    negativePrompt: payload.negative_prompt,
    seed: effectiveSeed,
  });

  // img2img extra fields
  if (isImg2Img) {
    const initBase64 = String(payload.image).replace(/^data:[^;]+;base64,/, "");
    endpoint = `${baseUrl}/sdapi/v1/img2img`;
    genBody = {
      init_images:        [initBase64],
      prompt:             payload.prompt,
      negative_prompt:    payload.negative_prompt || "",
      denoising_strength: payload.denoising_strength || 0.7,
      // Scaled: denoising_strength trims the schedule, so sending the plain
      // number would sample floor(steps × denoise) steps and the prompt would
      // barely move the picture (see planImageSteps above).
      steps:              img2imgSteps.sent,
      cfg_scale:          payload.cfg_scale,
      seed:               effectiveSeed,
      width:              payload.width,
      height:             payload.height,
      sampler_name:       payload.sampler || "euler_a",
      scheduler:          plan.scheduler,
      sample_method:      payload.sampler || "euler_a",
      batch_size:         1,
      n_iter:             1,
      send_images:        true,
      save_images:        false,
      reference_images:   payload.reference_images || [],
      reference_settings: payload.reference_settings || {},
      reference_mode:     normalizeReferenceMode(referenceSettings.mode),
    };
    if (Number(plan.clipSkip) > 0) genBody.clip_skip = Number(plan.clipSkip);
  }

  // Attempt real HTTP call
  let response;
  try {
    response = await fetchWithTimeoutAndRetry(endpoint, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      signal:  signal,
      body:    JSON.stringify(genBody),
    }, {
      timeoutMs: constraints?.requestTimeoutMs || DEFAULT_IMAGE_TIMEOUT_MS,
      retries: constraints?.requestRetries ?? 1,
      retryDelayMs: 2500,
    });

    if (response.ok) {
      const data = await response.json();
      // /sdapi/v1/* answers { images: [b64] }; /v1/images/generations answers
      // { data: [{ b64_json }] }. Both shapes are still read, because a backend
      // older than the sdapi family falls back to the OpenAI endpoint below.
      const imgB64 = data?.images?.[0] ?? data?.data?.[0]?.b64_json;
      if (imgB64) {
        const normalizedB64 = String(imgB64).replace(/^data:[^;]+;base64,/, "");
        const header = atob(normalizedB64.slice(0, 24));
        const isPng = header.charCodeAt(0) === 0x89 && header.slice(1, 4) === "PNG";
        const isJpeg = header.charCodeAt(0) === 0xff && header.charCodeAt(1) === 0xd8 && header.charCodeAt(2) === 0xff;
        const isWebp = header.slice(0, 4) === "RIFF" && header.slice(8, 12) === "WEBP";
        if (!isPng && !isJpeg && !isWebp) {
          throw new Error("Generation returned an invalid image payload instead of a real PNG/JPEG/WebP.");
        }
        const durationSec = parseFloat(((Date.now() - startTime) / 1000).toFixed(1));
        return {
          image:        `data:image/png;base64,${normalizedB64}`,
          // The seed the request actually carried. A positive one is the user's
          // own; when they asked for a random one, this is the number chosen
          // above, which is the number the engine received — so it reproduces.
          seed:         data.data?.[0]?.seed ?? effectiveSeed,
          duration_sec: durationSec,
          // What the request asked for, what it carried, and whether the backend
          // ceiling stopped the run short of the requested steps. A txt2img run
          // is never scaled, but hires adds a second pass whose steps are extra;
          // `hires` reports that separately instead of inflating the count.
          steps:        img2imgSteps.steps,
          stepsSent:    img2imgSteps.sent,
          stepsCapped:  img2imgSteps.capped,
          // The denoise the request carried. For img2img this is the clamped
          // reference setting, not the image's own strength field: they are the
          // same knob, and only one of them reaches the wire. Reported so the
          // metadata can record what ran rather than what a slider said.
          denoise:      isImg2Img ? img2imgSteps.strength : null,
          hires:        isImg2Img ? null : { ...plan.hires },
          family:       plan.family,
          preset:       plan.preset,
        };
      }
    } else if (!isImg2Img && [400, 404, 405, 501].includes(response.status) && await looksLikeMissingSdapi(response)) {
      // A backend that predates /sdapi/v1/txt2img. Fall back to the OpenAI
      // endpoint, which carries only prompt/size — worse, but it is the only
      // thing that answers. Reported through `degraded` so the UI can say so
      // instead of quietly losing the settings the user chose.
      console.warn("This backend has no /sdapi/v1/txt2img; falling back to /v1/images/generations (settings are limited).");
      return await generateImageViaOpenAiCompat({
        baseUrl, payload, prompt: payload.prompt, negativePrompt: payload.negative_prompt,
        seed: payload.seed, signal, constraints, startTime,
      });
    } else {
      let errMsg = `Generation failed (HTTP ${response.status})`;
      try {
        const errJson = await response.json();
        // build_sdapi_img_gen_request answers {error: "invalid params"} — a
        // string, not an object — so the status alone was being shown and the
        // reason thrown away.
        const detail = errJson?.detail
          || (typeof errJson?.error === "string" ? errJson.error : errJson?.error?.message)
          || errJson?.message;
        // Keeps the "Generation failed" prefix: the catch below uses it to tell
        // a real generation error apart from a dead connection, and a message
        // that dropped it sent a bad-request straight to "the server crashed".
        if (detail) errMsg = `Generation failed (HTTP ${response.status}): ${detail}`;
      } catch (_) {}
      throw new Error(errMsg);
    }
  } catch (err) {
    if (err.name === "AbortError" || err.message.startsWith("Generation failed")) throw err;
    console.warn("Could not reach local server.", err);
    throw new Error(
      "The image generation server is not responding or crashed. " +
      "Try restarting the backend from Model Manager, or check the terminal for a backend error."
    );
  }
}

/**
 * Did the backend answer "I have no /sdapi/v1/txt2img"?
 *
 * A 404 from a server that is otherwise alive, or a body that names the route,
 * is that answer. Anything else (a real bad-request, an OOM) must not be
 * retried against an endpoint that would ignore half the settings.
 */
async function looksLikeMissingSdapi(response) {
  try {
    const text = await response.clone().text();
    if (response.status === 404 && !/prompt/i.test(text)) return true;
    if (/404|not found|no such|unknown route|unsupported/i.test(text) && /txt2img|sdapi/i.test(text)) return true;
    return false;
  } catch (_) {
    return response.status === 404 || response.status === 405;
  }
}

/**
 * The last-resort path for a backend without the sdapi family.
 *
 * Kept deliberately small and honest: this endpoint reads only prompt, n, size
 * and output format, so the caller is told the run is degraded instead of being
 * shown settings that were not applied.
 */
async function generateImageViaOpenAiCompat({ baseUrl, payload, prompt, negativePrompt, seed, signal, constraints, startTime }) {
  // Same reason as the sdapi path: this route does not echo a seed either, so
  // -1 has to be resolved where it can be reported.
  const requestedSeed = Number.isFinite(Number(seed)) ? Math.round(Number(seed)) : -1;
  const effectiveSeed = requestedSeed >= 0 ? requestedSeed : Math.floor(Math.random() * 4294967296);

  const response = await fetchWithTimeoutAndRetry(`${baseUrl}/v1/images/generations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      prompt,
      negative_prompt: negativePrompt || "",
      n: 1,
      size: `${payload.width}x${payload.height}`,
      response_format: "b64_json",
      // Still sent: a backend newer than the pin does read these here.
      steps: payload.steps,
      cfg_scale: payload.cfg_scale,
      seed: effectiveSeed,
      sample_method: payload.sampler || "euler_a",
    }),
  }, {
    timeoutMs: constraints?.requestTimeoutMs || DEFAULT_IMAGE_TIMEOUT_MS,
    retries: constraints?.requestRetries ?? 1,
    retryDelayMs: 2500,
  });
  // The body is read once, as text, and parsed here: readJsonResponse() also
  // consumes it, so calling both left this function parsing an empty object and
  // reporting "no image" for a perfectly good response.
  const rawText = await response.text();
  let data = {};
  try {
    data = JSON.parse(rawText || "{}");
  } catch (_) {
    throw new Error("The local server returned an invalid generation response.");
  }
  if (!response.ok || data?.ok === false) {
    throw new Error(data?.error?.message || data?.error || data?.detail || `Generation failed (HTTP ${response.status})`);
  }
  const imgB64 = data?.data?.[0]?.b64_json ?? data?.images?.[0];
  if (!imgB64) throw new Error("Generation returned no image.");
  const normalizedB64 = String(imgB64).replace(/^data:[^;]+;base64,/, "");
  return {
    image: `data:image/png;base64,${normalizedB64}`,
    seed: data.data?.[0]?.seed ?? effectiveSeed,
    duration_sec: parseFloat(((Date.now() - startTime) / 1000).toFixed(1)),
    steps: payload.steps,
    stepsSent: payload.steps,
    stepsCapped: false,
    hires: null,
    degraded: "This backend has no /sdapi/v1/txt2img, so steps, CFG, sampler and the negative prompt were not applied.",
  };
}

/**
 * The numbers a prompt will really be generated with.
 *
 * One function, called by the Generator to render the preview chips and by
 * generateImage to build the request, so the screen and the wire cannot drift.
 *
 * Precedence is deliberate: **what the user set always wins.** The plan fills in
 * only the blanks — the sampler and scheduler the family wants when the user has
 * never chosen one, the negative prompt when the field is empty, clip skip, and
 * the high-res pass — and clamps the high-res pass to what the machine can
 * afford. Nothing is silently overridden; a preset is applied to `constraints`
 * by the UI (see applyQualityPreset), where the user can see the numbers change.
 */
/**
 * Which family to plan for.
 *
 * Filename detection is exact, so it wins whenever it recognises the model. The
 * stored family is only a fallback for a model whose name says nothing — and it
 * must never override a name it disagrees with, because that is how a switch from
 * SDXL to Z-Image planned 28 steps at CFG 5 for a distilled model that wants 8 at
 * CFG 1.
 */
function familyFor(activeModelName, storedFamily) {
  const detected = detectModelFamily(activeModelName);
  if (detected && detected !== "unknown") return detected;
  const stored = String(storedFamily || "").trim().toLowerCase();
  return stored || detected;
}

export function resolveImagePlan(constraints = {}, activeModelName = "") {
  // The shape is resolved by the shared module, so the request and the chip
  // cannot disagree about which pixels are about to be sampled.
  const plan = planImageQuality({
    model: activeModelName,
    // Same rule as applyQualityPreset: a family recorded for a different model
    // must not decide this one's sampler.
    family: familyFor(activeModelName, constraints?.modelFamily),
    tier: constraints?.hardwareTier,
    vramGb: constraints?.vramGb,
    preset: constraints?.qualityPreset,
    aspect: constraints?.aspect,
  });

  const numberOr = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const textOr = (value, fallback) => {
    const s = String(value ?? "").trim();
    return s && s !== "auto" ? s : fallback;
  };
  const to64 = (value, fallback) => Math.max(64, Math.round(numberOr(value, fallback) / 64) * 64);

  const hiresChosen = constraints?.hiresFix;
  // Does the plan own the canvas, or does an explicit pixel size? This must be
  // "did the user pick a shape", not "is the result one of the shapes" — the
  // family's own default canvas is square too, and treating that as a choice
  // silently threw away a typed 768×512.
  const shaped = plan.shapeChosen === true;

  const resolved = {
    ...plan,

    steps: Math.round(numberOr(constraints?.steps, plan.steps)),
    cfgScale: Number.isFinite(Number(constraints?.cfgScale)) && Number(constraints?.cfgScale) > 0
      ? Number(constraints.cfgScale)
      : plan.cfgScale,
    sampler: textOr(constraints?.sampler, plan.sampler),
    scheduler: textOr(constraints?.scheduler, plan.scheduler),
    clipSkip: Number.isFinite(Number(constraints?.clipSkip)) ? Number(constraints.clipSkip) : plan.clipSkip,
    // When a shape is chosen the plan has already turned it into pixels, and
    // those are the answer — `constraints.width` is only a stale copy a preset
    // wrote earlier. Letting it win here is exactly the disagreement (a row
    // reading "Wide" over a square request) that the shared module exists to
    // prevent, so it is checked here as well as there.
    width: to64(shaped ? plan.width : constraints?.width, plan.width),
    height: to64(shaped ? plan.height : constraints?.height, plan.height),
    // The user can switch the second pass off; they cannot switch it on where the
    // machine has no budget for it (a 4 GB card asked for 2× hires does not
    // produce a slower image, it produces an out-of-memory error).
    hires: hiresChosen === false || !plan.hires.enabled ? { ...plan.hires, enabled: false } : plan.hires,
    negativePrompt: String(constraints?.negativePromptDefault || "").trim() || plan.negativePrompt,
  };

  // The badge has to tell the truth: say "custom" whenever the numbers on screen
  // are not the ones the named preset would produce — whoever changed them, and
  // whether or not the constraint object was marked by a hand edit. A preset
  // label over numbers that are not the preset's is exactly the kind of quiet
  // disagreement this workspace is being fixed for.
  const asPreset = planImageQuality({
    model: activeModelName,
    // The comparison must plan for the same model the plan above did, or a stale
    // family would flag every switch as "custom" for the wrong reason.
    family: familyFor(activeModelName, constraints?.modelFamily),
    tier: constraints?.hardwareTier,
    vramGb: constraints?.vramGb,
    preset: resolved.preset,
  });
  // Size is compared only when nothing else owns the canvas: with a shape
  // chosen the pixels are the shape's, not the preset's, so comparing them
  // would relabel "Best on a wide canvas" as "custom" and hide the preset the
  // user actually picked.
  const comparesSize = !shaped;
  const differs = resolved.steps !== asPreset.steps
    || Math.abs(Number(resolved.cfgScale) - Number(asPreset.cfgScale)) > 1e-6
    || resolved.sampler !== asPreset.sampler
    || resolved.scheduler !== asPreset.scheduler
    || (comparesSize && (resolved.width !== asPreset.width || resolved.height !== asPreset.height));
  if (differs && constraints?.qualityPreset !== "custom") resolved.preset = "custom";
  if (constraints?.qualityPreset === "custom") resolved.preset = "custom";
  return resolved;
}

/**
 * Write a preset onto the constraints the UI edits.
 *
 * Called when the user picks Draft / Balanced / Best, so the sliders move to the
 * numbers the preset means. This is the "simple face" of the workspace: one
 * click, visible consequences, every knob still reachable afterwards.
 */
export function applyQualityPreset(constraints = {}, preset, activeModelName = "", tier = "") {
  // The family comes from the model being *switched to*, not from the constraints.
  //
  // `constraints.modelFamily` still describes the model that was loaded a moment
  // ago: App.jsx assigns it in the same handler that calls this, so reading the
  // stale value meant a switch from SDXL to Z-Image Turbo planned at SDXL's 28
  // steps and CFG 5 — and a distilled model at CFG 5 produces the burnt,
  // over-saturated look that gets blamed on the model itself. The filename check
  // is exact (`detectModelFamily`), so it is the better answer whenever there is a
  // filename to check; the stored family remains the fallback for a caller that
  // has none, and stays an explicit choice for a caller that passes a real hint
  // while the model is already loaded.
  const plan = planImageQuality({
    model: activeModelName,
    // Only trust the stored family when it describes this same model. Otherwise
    // the filename decides — see the note above.
    family: familyFor(activeModelName, constraints?.modelFamily),
    tier: constraints?.hardwareTier || tier,
    vramGb: constraints?.vramGb,
    preset,
    // The shape survives a preset change: Draft/Best changes how hard the model
    // works, not what shape the picture is.
    aspect: constraints?.aspect,
  });
  return {
    ...constraints,
    qualityPreset: preset,
    qualityPinned: false,
    steps: plan.steps,
    cfgScale: plan.cfgScale,
    sampler: plan.sampler,
    scheduler: plan.scheduler,
    clipSkip: plan.clipSkip,
    width: plan.width,
    height: plan.height,
    hiresFix: plan.hires.enabled,
    vaeTiling: plan.vaeTiling,
  };
}

export { detectModelFamily, planImageQuality };

// Perform model file import (copy to USB in Tauri, simulated in Web mode)
export async function importModelFile(sourcePath, onProgress, signal) {
  if (sourcePath instanceof File) {
    const file = sourcePath;
    const isLocalMode = isLocalServerMode();
    if (!isLocalMode) {
      throw new Error("File import requires the local image generator server.");
    }

    await uploadModelFile(file, onProgress, signal);
    return { response: "Model imported successfully" };
  }

  if (isTauri()) {
    const { listen } = await import("@tauri-apps/api/event");

    let unlisten = null;
    if (onProgress) {
      unlisten = await listen("import-progress", (event) => {
        onProgress(event.payload);
      });
    }

    try {
      const response = await invoke("import_model_file", { sourcePath });
      return { response, unlisten };
    } catch (e) {
      if (unlisten) unlisten();
      throw e;
    }
  }

  // Fallback simulation in browser
  const filename = sourcePath.split(/[\\/]/).pop() || "imported_model.gguf";
  console.log(`Web Mode: Simulating copying ${filename} to USB models folder`);

  const totalSteps = 40;
  const start = Date.now();

  for (let i = 1; i <= totalSteps; i++) {
    if (signal?.aborted) {
      throw new DOMException("The user aborted a request.", "AbortError");
    }
    await new Promise((r) => setTimeout(r, 150)); // ~6 seconds copy total
    const progress = (i / totalSteps) * 100;
    const elapsedSecs = (Date.now() - start) / 1000;
    const speed = 40 + Math.sin(i) * 5 + Math.random() * 2; // ~42 MB/s
    const eta = (totalSteps - i) * 0.15;

    if (onProgress) {
      onProgress({
        filename,
        progress,
        speed_mb_s: speed,
        eta_secs: eta,
        status: "Copying to USB..."
      });
    }
  }

  // Save to localStorage
  const saved = localStorage.getItem("imported-models");
  const imported = saved ? JSON.parse(saved) : [];
  if (!imported.includes(filename)) {
    imported.push({ filename, sizeBytes: 0, size: "Unknown" });
    localStorage.setItem("imported-models", JSON.stringify(imported));
  }

  return { response: "Model imported successfully" };
}

function uploadModelFile(file, onProgress, signal) {
  return uploadModelFileToEndpoint(file, "/api/import-model", onProgress, signal);
}

function uploadModelFileToEndpoint(file, endpoint, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const startedAt = Date.now();
    let abortedByUser = false;

    xhr.open("POST", `${endpoint}?filename=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");

    const abortUpload = () => {
      abortedByUser = true;
      xhr.abort();
    };
    if (signal) {
      if (signal.aborted) {
        abortUpload();
      } else {
        signal.addEventListener("abort", abortUpload, { once: true });
      }
    }

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable || !onProgress) return;

      const elapsedSecs = Math.max(0.1, (Date.now() - startedAt) / 1000);
      const speedBytes = event.loaded / elapsedSecs;
      const remainingBytes = Math.max(0, event.total - event.loaded);
      onProgress({
        filename: file.name,
        progress: (event.loaded / event.total) * 100,
        speed_mb_s: speedBytes / (1024 * 1024),
        eta_secs: remainingBytes / Math.max(1, speedBytes),
        status: "Copying to models folder..."
      });
    };

    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch (_) {}

      if (xhr.status >= 200 && xhr.status < 300 && data.ok !== false) {
        if (onProgress) {
          onProgress({
            filename: file.name,
            progress: 100,
            speed_mb_s: 0,
            eta_secs: 0,
            status: "Import complete"
          });
        }
        resolve(data);
      } else {
        reject(new Error(data.error || `Import failed (HTTP ${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error("Import failed while uploading the file."));
    xhr.onabort = () => reject(new DOMException(abortedByUser ? "Import cancelled by user." : "Import aborted.", "AbortError"));
    xhr.send(file);
  });
}

// Delete model file (Tauri disk deletion or localStorage cleanup)
export async function deleteModel(filename) {
  if (isTauri()) {
    return await invoke("delete_model_file", { filename });
  }

  if (isLocalServerMode()) {
    try {
      const res = await fetch("/api/delete-model", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to delete model file");
      }
      return data;
    } catch (err) {
      console.error("Failed to delete model via local API:", err);
      throw err;
    }
  }

  // Browser Mode
  const saved = localStorage.getItem("imported-models");
  let imported = saved ? JSON.parse(saved) : [];
  imported = imported.filter((model) => normalizeModel(model).filename !== filename);
  localStorage.setItem("imported-models", JSON.stringify(imported));
  return `Simulated deletion of ${filename} from browser session`;
}

// Ping the server to check if it is active and responding
export async function pingServer() {
  const baseUrl = await getBackendBaseUrl();
  try {
    const response = await fetch(`${baseUrl}/v1/models`, { method: "GET" });
    return response.ok;
  } catch (e) {
    return false;
  }
}

// Wait for the server to be ready by polling
export async function waitForServerReady(maxAttempts = 30) {
  const attempts = isTauri() || isLocalServerMode() ? maxAttempts : 3;
  for (let i = 0; i < attempts; i++) {
    let ok = false;
    if (isLocalServerMode()) {
      const status = await getBackendStatus();
      ok = Boolean(status.ready);
    } else {
      ok = await pingServer();
    }
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 500)); // check every 500ms
  }
  return false;
}

// Start model file download from a URL on the server
export async function downloadModel(url) {
  try {
    const res = await fetch("/api/download-model", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url })
    });
    return await res.json();
  } catch (e) {
    console.error("Failed to start model download:", e);
    return { ok: false, error: e.message };
  }
}

export async function downloadOpenVinoModel(modelId) {
  try {
    const res = await fetch("/api/download-openvino-model", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_id: modelId })
    });
    return await readJsonResponse(res, "The local server returned an invalid OpenVINO download response.");
  } catch (e) {
    console.error("Failed to start OpenVINO model download:", e);
    return { ok: false, error: e.message };
  }
}

export async function cancelModelDownload(filename = "") {
  try {
    const res = await fetch("/api/cancel-download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename }),
    });
    return await res.json();
  } catch (e) {
    console.error("Failed to cancel model download:", e);
    return { ok: false, error: e.message };
  }
}

// Get the server-side model download progress
export async function getDownloadProgress() {
  try {
    const res = await fetch("/api/download-progress");
    return await res.json();
  } catch (e) {
    console.error("Failed to get download progress:", e);
    return { active: false, error: e.message };
  }
}

// Get the server-side image generation progress
export async function getGenerationProgress() {
  try {
    const res = await fetch("/api/generation-progress");
    return await res.json();
  } catch (e) {
    console.error("Failed to get generation progress:", e);
    return { active: false, error: e.message };
  }
}




export async function getImageToVideoCapabilityStatus() {
  const res = await fetch("/api/capabilities/image-to-video/status");
  return await readJsonResponse(res, "Invalid Image-to-Video capability response.");
}

export async function installImageToVideoCapability(repair = false) {
  const res = await fetch("/api/capabilities/image-to-video/install", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repair }),
  });
  return await readJsonResponse(res, "Invalid Image-to-Video installation response.");
}

export async function getImageToVideoCompatibility() {
  const res = await fetch("/api/image-to-video/compatibility");
  return await readJsonResponse(res, "Invalid image-to-video compatibility response.");
}

export async function generateImageToVideo(payload) {
  const res = await fetch("/api/image-to-video/generate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  return await readJsonResponse(res, "Invalid image-to-video generation response.");
}

// LUKE_AI_I2V_RUNTIME_CAPABILITY_SERVICE_V1
export async function getImageToVideoRuntimeCapability() {
  const response =
    await fetch(
      "/api/capabilities/image-to-video/runtime",
      {
        method: "GET",
        headers: {
          Accept:
            "application/json",
        },
      },
    );

  let data = {};

  try {
    data =
      await response.json();
  } catch {
    data = {};
  }

  if (!response.ok) {
    throw new Error(
      data?.error ||
      `Image-to-Video runtime health request failed (${response.status})`,
    );
  }

  return (
    data?.runtime ||
    data
  );
}

// LUKE_AI_I2V_ASYNC_JOB_SERVICE_V1
async function requestImageToVideoJobApi(
  url,
  options = {},
) {
  const response =
    await fetch(
      url,
      {
        ...options,
        headers: {
          Accept:
            "application/json",
          ...(options.body
            ? {
                "Content-Type":
                  "application/json",
              }
            : {}),
          ...(options.headers || {}),
        },
      },
    );

  let data = {};

  try {
    data =
      await response.json();
  } catch {
    data = {};
  }

  if (!response.ok) {
    throw new Error(
      data?.error ||
      `Image-to-Video job request failed (${response.status})`,
    );
  }

  return data;
}

export async function createImageToVideoJob(
  payload,
) {
  const data =
    await requestImageToVideoJobApi(
      "/api/image-to-video/jobs",
      {
        method: "POST",
        body:
          JSON.stringify({
            payload,
          }),
      },
    );

  return data.job;
}

export async function getImageToVideoJob(
  jobId,
) {
  const data =
    await requestImageToVideoJobApi(
      `/api/image-to-video/jobs/${encodeURIComponent(jobId)}`,
    );

  return data.job;
}

export async function listImageToVideoJobs(
  limit = 20,
) {
  return requestImageToVideoJobApi(
    `/api/image-to-video/jobs?limit=${encodeURIComponent(limit)}`,
  );
}

export async function cancelImageToVideoJob(
  jobId,
) {
  const data =
    await requestImageToVideoJobApi(
      `/api/image-to-video/jobs/${encodeURIComponent(jobId)}/cancel`,
      {
        method: "POST",
      },
    );

  return data.job;
}

export async function retryImageToVideoJob(
  jobId,
) {
  const data =
    await requestImageToVideoJobApi(
      `/api/image-to-video/jobs/${encodeURIComponent(jobId)}/retry`,
      {
        method: "POST",
      },
    );

  return data.job;
}

// LUKE_AI_I2V_RECOVERY_SERVICE_V1
export async function getImageToVideoRecoveryStatus() {
  const response =
    await fetch(
      "/api/image-to-video/recovery",
      {
        headers: {
          Accept:
            "application/json",
        },
      },
    );

  const data =
    await response.json();

  if (!response.ok) {
    throw new Error(
      data?.error ||
      "Unable to read Image-to-Video recovery status.",
    );
  }

  return data;
}

export async function getImageToVideoMaintenanceStatus() {
  const response =
    await fetch(
      "/api/image-to-video/maintenance/status",
      {
        headers: {
          Accept:
            "application/json",
        },
      },
    );

  const data =
    await response.json();

  if (!response.ok) {
    throw new Error(
      data?.error ||
      "Unable to read Image-to-Video maintenance status.",
    );
  }

  return data;
}

// LUKE_AI_I2V_BATCH_CONTROLS_SERVICE_V1
async function imageToVideoBatchAction(
  batchId,
  action,
) {
  const response =
    await fetch(
      `/api/image-to-video/batches/${encodeURIComponent(
        batchId,
      )}/${action}`,
      {
        method: "POST",
        headers: {
          Accept:
            "application/json",
        },
      },
    );

  const data =
    await response.json();

  if (!response.ok) {
    throw new Error(
      data?.error ||
        "Image-to-Video Batch action failed.",
    );
  }

  return data;
}

export function pauseImageToVideoBatch(
  batchId,
) {
  return imageToVideoBatchAction(
    batchId,
    "pause",
  );
}

export function resumeImageToVideoBatch(
  batchId,
) {
  return imageToVideoBatchAction(
    batchId,
    "resume",
  );
}

export function cancelImageToVideoBatch(
  batchId,
) {
  return imageToVideoBatchAction(
    batchId,
    "cancel",
  );
}

export function getRetryableImageToVideoBatchJobs(
  batchId,
) {
  return imageToVideoBatchAction(
    batchId,
    "retry-failed",
  );
}

export async function skipImageToVideoBatchJob(
  batchId,
  jobId,
) {
  const response =
    await fetch(
      `/api/image-to-video/batches/${encodeURIComponent(
        batchId,
      )}/jobs/${encodeURIComponent(
        jobId,
      )}/skip`,
      {
        method: "POST",
        headers: {
          Accept:
            "application/json",
        },
      },
    );

  const data =
    await response.json();

  if (!response.ok) {
    throw new Error(
      data?.error ||
        "Unable to skip Batch job.",
    );
  }

  return data;
}

// LUKE_AI_ASSET_REGISTRY_SERVICE_V1
async function assetApiRequest(
  requestPath,
  options = {},
) {
  const response =
    await fetch(
      requestPath,
      {
        ...options,

        headers: {
          Accept:
            "application/json",

          ...(
            options.body
              ? {
                  "Content-Type":
                    "application/json",
                }
              : {}
          ),

          ...options.headers,
        },
      },
    );

  const data =
    await response.json();

  if (!response.ok) {
    throw new Error(
      data?.error ||
        "Asset Registry request failed.",
    );
  }

  return data;
}

export function listAssets(
  filters = {},
) {
  const params =
    new URLSearchParams();

  for (
    const [
      key,
      value,
    ] of
    Object.entries(filters)
  ) {
    if (
      value !== undefined &&
      value !== null &&
      value !== ""
    ) {
      params.set(
        key,
        String(value),
      );
    }
  }

  const query =
    params.toString();

  return assetApiRequest(
    `/api/assets${
      query
        ? `?${query}`
        : ""
    }`,
  );
}

export function createAsset(
  payload
) {
  return assetApiRequest(
    "/api/assets",
    {
      method: "POST",

      body:
        JSON.stringify(
          payload || {},
        ),
    },
  );
}

export function getAsset(
  assetId
) {
  return assetApiRequest(
    `/api/assets/${encodeURIComponent(
      assetId,
    )}`,
  );
}

export function updateAsset(
  assetId,
  patch
) {
  return assetApiRequest(
    `/api/assets/${encodeURIComponent(
      assetId,
    )}`,
    {
      method: "PATCH",

      body:
        JSON.stringify(
          patch || {},
        ),
    },
  );
}

export function deleteAsset(
  assetId
) {
  return assetApiRequest(
    `/api/assets/${encodeURIComponent(
      assetId,
    )}`,
    {
      method: "DELETE",
    },
  );
}

// LUKE_AI_REFERENCE_UPLOAD_SERVICE_V1
export async function uploadReferenceAsset(
  payload
) {
  const response =
    await fetch(
      "/api/references/upload",
      {
        method: "POST",

        headers: {
          Accept:
            "application/json",

          "Content-Type":
            "application/json",
        },

        body:
          JSON.stringify(
            payload || {}
          ),
      }
    );

  const data =
    await response.json();

  if (!response.ok) {
    throw new Error(
      data?.error ||
      "Reference upload failed."
    );
  }

  return data;
}
// Thai image-prompt support. Stable Diffusion / CLIP text encoders cannot read
// Thai script, so Thai prompts must be translated + expanded into English via
// the local text LLM before generation. See Generator.jsx autoTranslateThai.
const THAI_CHAR_RANGE = /[\u0E00-\u0E7F]/;
export function containsThai(text) {
  return THAI_CHAR_RANGE.test(String(text || ""));
}
export function cleanEnhancedPrompt(text) {
  let out = String(text || "").trim();
  if (out.length > 1 && out.startsWith('"') && out.endsWith('"')) {
    out = out.slice(1, -1);
  }
  out = out.replace(/^Here is the (expanded|translated) prompt:?\s*/i, "");
  out = out.replace(/^(Enhanced|Translated) prompt:?\s*/i, "");
  return out.trim();
}
