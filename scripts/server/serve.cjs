
function lukeArchiveChatMarkdown(req, res, projectRoot) {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const id = String(body.id || "chat").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
      const title = String(body.title || id);
      const markdown = String(body.markdown || "");
      const dir = require("path").join(projectRoot, "app", "chat-history");
      require("fs").mkdirSync(dir, { recursive: true });
      const file = require("path").join(dir, id + ".md");
      const header = "# " + title + "\\n\\n";
      require("fs").writeFileSync(file, header + markdown, "utf8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: "app/chat-history/" + id + ".md" }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err.message || err) }));
    }
  });
}

// LUKE_IMAGE_QUALITY_PROFILE_V1
// Which settings produce a good image for a model on a machine, and the exact
// body /sdapi/v1/txt2img reads. The Generator imports the same module, so the
// numbers it shows and the numbers it sends cannot drift — the arrangement the
// step-budget rule (img2img-steps.cjs) follows too.
const {
  planImageQuality,
  hardwareImageProfile: planImageQualityProfile,
  detectModelFamily,
} = require("./image-quality.cjs");

// LUKE_SOCIAL_AGENCY_RUNTIME_IMPORT_V1
const { SocialAgencyRuntime } = require("./social-agency-runtime.cjs");
// LUKE_AI_WORKFLOW_BUILDER_V1
const { AiWorkflowRuntime } = require("./ai-workflow-runtime.cjs");

// LUKE_AI_I2V_MAINTENANCE_IMPORT_V1
const {
  planImageToVideoCleanup,
  applyImageToVideoCleanup,
} = require("./image-to-video-maintenance.cjs");

// LUKE_AI_I2V_PROCESS_RUNNER_IMPORT_V2
const {
  ImageToVideoProcessRunner,
} = require("./image-to-video-process-runner.cjs");

// LUKE_AI_I2V_JOB_MANAGER_IMPORT_V1
const {
  ImageToVideoJobManager,
} = require("./image-to-video-job-manager.cjs");

// LUKE_AI_TEXT_MODEL_ARENA_IMPORT_V1
const {
  createTextModelPool,
} = require("./text-model-pool.cjs");
const remoteTextProvider = require("./remote-text-provider.cjs");

// LUKE_AI_ONLINE_SURFACES_IMPORT_V1 — phases 1 to 4 live in their own modules
// so the 30k-line request router only has to wire them, not reimplement them.
const aiCatalog = require("./ai-provider-catalog.cjs");
const egressLedger = require("./egress-ledger.cjs");
const storageLocations = require("./storage-locations.cjs");
const lanPairing = require("./lan-pairing.cjs");
const onlineSurfaces = require("./online-surfaces.cjs");
const mcpServer = require("./mcp-server.cjs");
const channelRelay = require("./channel-relay.cjs");
// Free-credit media generation: usable while the grant lasts, then local.
// The module never stores card data, tops up credit or pays for a job.
const onlineMedia = require("./online-media.cjs");

/** Pull the user's words out of the three webhook shapes we accept. */
function channelInboundText(platform, body) {
  if (platform === "telegram") {
    return String(body?.message?.text || body?.edited_message?.text || "").trim();
  }
  if (platform === "discord") {
    return String(body?.data?.options?.[0]?.value || body?.content || "").trim();
  }
  const events = Array.isArray(body?.events) ? body.events : [];
  return String(events[0]?.message?.text || "").trim();
}

// LUKE_AI_TEXT_ARENA_EVALUATOR_IMPORT_V1
const {
  evaluateArenaResponses,
  buildJudgePrompt,
  parseJudgeResult,
} = require("./text-arena-evaluator.cjs");
const { MemoryCalibration } = require("./memory-calibration.cjs");
const {
  DEFAULT_UNIFIED_WORKING_SET_RATIO,
  PS_ARGS,
  gpuMemorySummary,
  residentBytesFromPs,
} = require("./gpu-memory-telemetry.cjs");
const { bytesToGib, gbShortfall } = require("./size-units.cjs");
const { appendErrorLines, explainFailure, unknownArchitecture, DEFAULT_LIMIT: LLM_ERROR_LIMIT } = require("./llm-error-log.cjs");
const { checkModel: checkModelIntegrity } = require("./model-integrity.cjs");
const backendArchLimits = require("./backend-architecture-limits.cjs");
const { findBackendLeftovers } = require("./backend-leftovers.cjs");
const loadOutlook = require("./model-load-outlook.cjs");
// What loads have cost, kept across restarts: the completion line alone dies
// with the process, so the app could never show that the copy worked.
const loadHistory = require("./load-history.cjs");
const { TelemetryDemand } = require("./telemetry-demand.cjs");
const {
  ENGINE_RULES,
  assessMemoryPressure,
  parseCompressorBytes,
  parseMeminfo,
  parseSwapUsage,
  planMakeRoom,
  planRelease,
  policyFor,
} = require("./resource-governor.cjs");
const {
  readConfig: readContextCompactionConfig,
  compactForChat,
  payloadTokens,
} = require("./context-compaction.cjs");
const {
  LADDER: CONTEXT_LADDER,
  parseKvSelfSizeMib,
  planContextSize,
  readKvProfile,
  recordKvProfile,
} = require("./context-size-planner.cjs");
const {
  countPromptTokens,
  fitMessagesToContext,
  holdLlmSlot,
  isConnectionLossError,
  withLlmSlot,
} = require("./llm-request-guard.cjs");
const { toolCallingArgs } = require("./llm-tool-calling.cjs");
const textProfiles = require("./text-profiles.cjs");
const codingAgentModels = require("./coding-agent-models.cjs");

// Which slot (chat | work) the resident text model is serving. Set on activate,
// re-derived whenever a model is started by hand.
let activeTextProfileId = null;

// LUKE_AI_TEXT_MODEL_ARENA_SINGLETON_V1
let textModelPoolInstance = null;
// Learns the real GPU/Metal working set from backend output and remembers
// out-of-memory crashes so the budget tightens itself on small machines.
const memoryCalibration = new MemoryCalibration({ logger: console });
// Samples hardware only while a client is actually watching the monitor, so a
// server left running with the browser closed stops waking vm_stat / nvidia-smi
// / a whole `llama-server --list-devices` every five seconds.
const telemetryDemand = new TelemetryDemand({ logger: console });

// conversationId/runId → active arena run state
const activeArenaRuns = new Map();

/**
 * Arena policy = shipped defaults (tracked config) + user choices (untracked).
 *
 * Settings the user changes in the UI used to be written straight into
 * app/config/text-chat/model-arena-policy.json. That file is tracked, so every
 * `git pull` on a machine that had been used was refused with "Your local
 * changes would be overwritten by merge". Machine specific state must never
 * live in a tracked file, so user choices now go to runtime-state instead.
 */
// path/ROOT are declared further down the file, so the locations are resolved
// lazily.
function arenaPolicyPath() {
  return path.join(ROOT, "app", "config", "text-chat", "model-arena-policy.json");
}

function arenaPolicyOverridesPath() {
  return path.join(ROOT, "app", "runtime-state", "text-chat", "model-arena-policy.overrides.json");
}

function readArenaPolicyOverrides() {
  return readJsonFile(arenaPolicyOverridesPath(), {}) || {};
}

function writeArenaPolicyOverrides(overrides) {
  try {
    const target = arenaPolicyOverridesPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(overrides, null, 2)}\n`, "utf8");
    return true;
  } catch (_) {
    return false;
  }
}

function readModelArenaPolicy() {
  const defaults = readJsonFile(arenaPolicyPath(), {}) || {};
  const overrides = readArenaPolicyOverrides();
  return {
    ...defaults,
    ...overrides,
    selection: { ...(defaults.selection || {}), ...(overrides.selection || {}) },
    runtime: { ...(defaults.runtime || {}), ...(overrides.runtime || {}) },
    judge: { ...(defaults.judge || {}), ...(overrides.judge || {}) },
    evaluation: { ...(defaults.evaluation || {}), ...(overrides.evaluation || {}) },
    arena: { ...(defaults.arena || {}), ...(overrides.arena || {}) },
    memory: { ...(defaults.memory || {}), ...(overrides.memory || {}) },
  };
}

/**
 * Lazily builds the arena pool. The pool owns its own llama.cpp processes so
 * several chat models can stay resident while the classic single-model runtime
 * (`/api/llm/start`) keeps its own instance.
 */
function getTextModelPool() {
  if (textModelPoolInstance) return textModelPoolInstance;

  textModelPoolInstance = createTextModelPool({
    root: ROOT,
    modelsDir: LLM_MODELS,
    policyPath: path.join(ROOT, "app", "config", "text-chat", "model-arena-policy.json"),
    statePath: path.join(ROOT, "app", "runtime-state", "text-chat", "model-arena.json"),
    resolveBackend: async () => {
      const override = String(process.env.LUKE_AI_ARENA_LLAMA_SERVER || "").trim();
      if (override && fs.existsSync(override)) {
        return { key: "arena-override", path: override, mode: "Arena backend" };
      }
      const backend = getLlmBackend();
      if (!backend) return null;
      return { key: backend.key, path: backend.path, mode: backend.mode };
    },
    onBackendOutput: (text) => {
      memoryCalibration.scan(text);
    },
    getPolicyOverrides: () => readArenaPolicyOverrides(),
    // The same saved mmap/mlock choice the single-model runtime honours, so a
    // preference set once does not quietly stop applying to Arena rounds.
    getRuntimePreferences: () => mmapPolicy.readPrefs(LLM_PREFS_DIR),
    getGpuInfo: () => {
      try {
        return getGpuInfo();
      } catch (_) {
        return null;
      }
    },
    listModels: () =>
      getLlmModels()
        .filter((model) => !model.isProjector)
        .map((model) => ({
          filename: model.filename,
          name: model.name || model.filename,
          sizeBytes: model.sizeBytes,
          size: model.size,
        })),
    logger: {
      info: (message) => console.log(`  ${message}`),
      warn: (message) => console.warn(`  ${message}`),
      error: (message) => console.error(`  ${message}`),
    },
  });

  return textModelPoolInstance;
}

function normalizeArenaModelIds(modelIds, policy = {}) {
  const maximum = Number(policy.selection?.maximumModels || 3);
  const listed = Array.isArray(modelIds) ? modelIds : [];
  const cleaned = [];
  for (const entry of listed) {
    const filename = path.basename(String(entry || "")).trim();
    if (!filename || !filename.toLowerCase().endsWith(".gguf")) continue;
    if (cleaned.includes(filename)) continue;
    cleaned.push(filename);
  }
  return cleaned.slice(0, Math.max(1, maximum));
}

// Set when something had to release the classic single-model chat server: an
// arena round that needs the room, or the resource governor on a machine that
// started swapping. The model is restored automatically the next time the user
// chats normally, so "making room" never leaves the machine without a chat
// model — that promise is what makes releasing it safe at all.
let releasedMainModel = null;

async function restoreReleasedMainModel() {
  if (!releasedMainModel) return false;
  const snapshot = releasedMainModel;
  releasedMainModel = null;
  if (llmReady || llmProc) return false;
  try {
    await startLlm({
      model: snapshot.model,
      contextSize: snapshot.contextSize || undefined,
      gpuLayers: snapshot.gpuLayers,
      threads: snapshot.threads || undefined,
    });
    console.log(
      `  [llm] restored ${snapshot.model}, released by ${snapshot.releasedBy || "the arena"}` +
        (snapshot.reason ? ` (${snapshot.reason})` : "") + "."
    );
    return true;
  } catch (error) {
    console.warn(`  [llm] could not restore ${snapshot.model}: ${error.message || error}`);
    return false;
  }
}

/**
 * Plans an arena round and, when the round only fits without the classic
 * single-model chat server, releases it for the duration of the round.
 *
 * On a small machine the chat model and two arena models cannot be resident at
 * the same time. The chat model is not needed while the arena answers, so it is
 * unloaded and reloads lazily the next time the user chats normally.
 */
async function planArenaRound(modelIds = [], policy = {}) {
  const minimum = Number(policy.selection?.minimumModels || 2);
  const notes = [];
  let plan = planArenaModels(modelIds, { minimumModels: minimum });
  if (!plan.blocking || policy.arena?.releaseMainModelDuringRound === false) {
    return { plan, notes };
  }

  const mainBytes = mainChatModelBytes();
  if (mainBytes <= 0) return { plan, notes };
  const mainGb = Number((mainBytes / 1024 ** 3).toFixed(2));
  if (plan.budget.estimateGb > plan.budget.availableGb + mainGb) return { plan, notes };

  const mainModelName = path.basename(String(llmSettings.model || "text model"));
  releasedMainModel = {
    model: mainModelName,
    contextSize: Number(llmSettings.contextSize) || 0,
    gpuLayers: Number.isFinite(Number(llmSettings.gpuLayers)) ? Number(llmSettings.gpuLayers) : -1,
    threads: Number(llmSettings.threads) || 0,
    releasedBy: "arena",
    reason: `an arena round needs ${plan.budget.estimateGb} GB and only ${plan.budget.availableGb} GB is free`,
    releasedAt: Date.now(),
  };
  await killLlm();
  notes.push({
    code: "ARENA_RELEASED_MAIN_MODEL",
    severity: "warning",
    message:
      `Unloaded the main chat model (${mainModelName}, ${mainGb} GB) to make room for this arena ` +
      `round. It reloads automatically the next time you chat without the arena.`,
  });
  plan = planArenaModels(modelIds, { minimumModels: minimum });
  return { plan, notes };
}

function mainChatModelBytes() {
  if (!(llmReady || llmProc) || !llmSettings.model) return 0;
  return estimateModelBytes(path.join(LLM_MODELS, path.basename(String(llmSettings.model))));
}

/**
 * Arena load planner.
 *
 * A round is only useful if every selected model can actually answer. Instead
 * of loading everything and letting the GPU run out of memory half way through
 * (which crashes the whole run), the planner measures the requested set against
 * the real pool and drops the biggest offenders until what remains fits.
 * The user is told exactly which model was removed and why.
 */
function planArenaModels(modelIds = [], { minimumModels = 2 } = {}) {
  const sizes = new Map(
    modelIds.map((modelId) => [modelId, estimateModelBytes(path.join(LLM_MODELS, modelId))])
  );
  const dropped = [];
  let selected = modelIds.slice();
  let budget = evaluateModelMemoryBudget({
    targetPaths: selected.map((modelId) => path.join(LLM_MODELS, modelId)),
    targetType: "arena",
  });

  // Comparing one model with itself is pointless, so once the plan drops below
  // the minimum the whole round is refused with an actionable message.
  const minimum = Math.max(1, Number(minimumModels) || 1);
  let blocking = null;

  while (budget.blocking && selected.length > 1) {
    const ordered = selected.slice().sort((left, right) => (sizes.get(right) || 0) - (sizes.get(left) || 0));
    const victim = ordered[0];
    selected = selected.filter((modelId) => modelId !== victim);
    const victimGb = Number(((sizes.get(victim) || 0) / 1024 ** 3).toFixed(2));
    dropped.push({
      modelId: victim,
      code: "ARENA_MODEL_DROPPED",
      severity: "warning",
      message:
        `Removed ${victim} (${victimGb} GB) from this round: the models already loaded leave ` +
        `about ${budget.availableGb} GB and this one would need about ${budget.estimateGb} GB. ` +
        `Unload a model in AI Library to compare ${modelIds.length} models again.`,
    });
    budget = evaluateModelMemoryBudget({
      targetPaths: selected.map((modelId) => path.join(LLM_MODELS, modelId)),
      targetType: "arena",
    });
  }

  if (selected.length < minimum && modelIds.length >= minimum) {
    const biggest = modelIds
      .slice()
      .sort((left, right) => (sizes.get(right) || 0) - (sizes.get(left) || 0))
      .slice(0, minimum);
    const neededGb = Number(
      ((biggest.reduce((sum, id) => sum + (sizes.get(id) || 0), 0) * 1.15) / 1024 ** 3 + 0.6 * minimum).toFixed(2)
    );
    blocking = {
      code: "ARENA_NEEDS_MORE_MEMORY",
      message:
        `Not enough memory for a ${minimum}-model arena: it needs about ${neededGb} GB but only ` +
        `about ${budget.availableGb} GB is left while ${budget.residentGb} GB is already loaded ` +
        `(pool ${budget.poolGb} GB). Unload a model in AI Library and run the round again.`,
    };
  }

  return { modelIds: selected, dropped, budget, blocking };
}

function extractArenaPrompt(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (!message || message.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .map((part) => (part && typeof part.text === "string" ? part.text : ""))
        .join("\n")
        .trim();
    }
  }
  return "";
}

/**
 * Releases every model the arena pool keeps resident. Used on shutdown so no
 * llama.cpp process is left behind when the app closes.
 */
async function unloadArenaPool() {
  if (!textModelPoolInstance) return;
  try {
    await textModelPoolInstance.unloadAll();
  } catch (error) {
    console.warn(`  [arena] failed to unload arena models: ${error.message}`);
  }
}

function stopArenaGeneration(conversationId) {
  const target = String(conversationId || "").trim();
  let stopped = false;
  for (const state of activeArenaRuns.values()) {
    if (target && state.conversationId !== target) continue;
    state.stopped = true;
    stopped = true;
    for (const controller of state.controllers.values()) {
      try {
        controller.abort();
      } catch (_) {}
    }
  }
  return { stopped, reason: stopped ? "Arena generation is stopping." : "No active arena run." };
}

/**
 * Cross-review pass: one loaded model ranks all candidate answers.
 * Falls back to the next usable model when the first judge fails.
 */
async function runArenaJudge({ pool, prompt, responses, policy, signal = null }) {
  const judgePolicy = policy.judge || {};
  const candidates = responses
    .filter((response) => response.usable && String(response.content || "").trim())
    .map((response) => ({ modelId: response.modelId, content: response.content }));

  if (candidates.length < 2) return null;

  const language = /[฀-๿]/.test(prompt) ? "Thai (ภาษาไทย)" : "";
  const judgePrompt = buildJudgePrompt({ prompt, responses: candidates, language });
  const ordered =
    judgePolicy.mode === "first-model"
      ? candidates
      : [...responses].sort((left, right) => right.score - left.score);

  const attempts = ordered.slice(0, 2);
  let lastError = null;

  for (const candidate of attempts) {
    if (signal?.aborted) return null;
    try {
      const result = await pool.generate({
        modelId: candidate.modelId,
        messages: [
          { role: "system", content: judgePrompt.system },
          { role: "user", content: judgePrompt.user },
        ],
        options: {
          temperature: Number(judgePolicy.temperature ?? 0.2),
          topP: Number(judgePolicy.topP ?? 0.85),
          maxTokens: Number(judgePolicy.maxTokens ?? 1024),
          timeoutMs: Number(judgePolicy.timeoutMs ?? 180000),
        },
        signal,
      });
      const parsed = parseJudgeResult(
        result.content,
        candidates.map((entry) => entry.modelId)
      );
      return { ...parsed, judgeModelId: candidate.modelId };
    } catch (error) {
      lastError = error;
      console.warn(`  [arena] judge pass failed on ${candidate.modelId}: ${error.message}`);
    }
  }

  return {
    ok: false,
    reason: lastError ? `judge-unavailable: ${lastError.message}` : "judge-unavailable",
    ranking: [],
    winnerModelId: null,
    summary: "",
    judgeModelId: null,
  };
}

async function streamArenaGeneration(req, res, body) {
  const policy = readModelArenaPolicy();
  if (policy.enabled === false) {
    json(res, 403, { ok: false, error: "Text Model Arena is disabled by policy." });
    return;
  }

  const modelIds = normalizeArenaModelIds(body.modelIds, policy);
  const minimum = Number(policy.selection?.minimumModels || 2);
  if (modelIds.length < minimum) {
    json(res, 400, {
      ok: false,
      error: `Select at least ${minimum} models for an arena round.`,
    });
    return;
  }

  const pool = getTextModelPool();
  const conversationId = String(body.conversationId || "").trim();
  const runId = createTextChatId("arena");
  const controllers = new Map();
  const state = {
    runId,
    conversationId,
    modelIds,
    status: "running",
    startedAt: new Date().toISOString(),
    stopped: false,
    controllers,
  };
  activeArenaRuns.set(runId, state);

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();

  const emit = (event, data) => writeTextGenerationEvent(res, event, { runId, ...data });

  try {
    emit("arena-start", {
      conversationId,
      modelIds,
      modelCount: modelIds.length,
      status: "loading",
    });

    const { plan, notes } = await planArenaRound(modelIds, policy);
    if (plan.blocking) {
      emit("error", {
        error: plan.blocking.message,
        code: plan.blocking.code,
        memoryBudget: plan.budget,
      });
      return;
    }
    const activeModelIds = plan.modelIds;
    state.modelIds = activeModelIds;

    const loaded = await pool.ensureLoaded(activeModelIds, body.options || {});
    emit("arena-ready", {
      modelIds: activeModelIds,
      instances: loaded.instances,
      failures: loaded.failures || [],
      warnings: [...notes, ...plan.dropped, ...(loaded.warnings || [])],
    });

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const prompt = extractArenaPrompt(messages);
    const options = body.options || {};

    const tasks = loaded.instances.map(async (instance) => {
      const controller = new AbortController();
      controllers.set(instance.modelId, controller);
      emit("model-start", { modelId: instance.modelId, status: "generating" });
      const startedAt = Date.now();
      try {
        const result = await pool.generate({
          modelId: instance.modelId,
          messages,
          options,
          signal: controller.signal,
          onDelta: (delta) => {
            emit("model-delta", { modelId: instance.modelId, content: delta });
          },
        });
        emit("model-complete", {
          modelId: instance.modelId,
          content: result.content,
          durationMs: result.durationMs,
        });
        return {
          modelId: instance.modelId,
          content: result.content,
          reasoningContent: result.reasoningContent,
          status: "completed",
          finishReason: result.finishReason,
          truncated: result.truncated,
          durationMs: result.durationMs,
          usage: result.usage,
          timings: result.timings,
          error: null,
        };
      } catch (error) {
        const stopped = state.stopped || error?.name === "AbortError";
        const response = {
          modelId: instance.modelId,
          content: "",
          status: stopped ? "stopped" : "failed",
          durationMs: Date.now() - startedAt,
          finishReason: null,
          truncated: false,
          error: stopped ? null : error.message || String(error),
        };
        emit(stopped ? "model-stopped" : "model-error", {
          modelId: instance.modelId,
          error: response.error,
        });
        return response;
      }
    });

    const rawResponses = await Promise.all(tasks);

    if (state.stopped) {
      emit("arena-complete", { stopped: true, evaluation: null });
      return;
    }

    const feedbackByModel = pool.getFeedback();
    const baseEvaluation = evaluateArenaResponses({
      prompt,
      responses: rawResponses,
      judgeResult: null,
      policy,
      feedbackByModel,
    });

    let judgeResult = null;
    const judgeEnabled =
      policy.judge?.enabled !== false && policy.evaluation?.mode !== "heuristic";
    const usable = baseEvaluation.responses.filter((response) => response.usable);

    if (judgeEnabled && usable.length >= 2) {
      emit("judging-start", {
        modelIds: usable.map((response) => response.modelId),
      });
      judgeResult = await runArenaJudge({
        pool,
        prompt,
        responses: baseEvaluation.responses,
        policy,
      });
      emit("judging-complete", {
        judge: {
          used: Boolean(judgeResult?.ok),
          judgeModelId: judgeResult?.judgeModelId || null,
          winnerModelId: judgeResult?.winnerModelId || null,
          summary: judgeResult?.summary || "",
          reason: judgeResult?.reason || "",
        },
      });
    }

    const evaluation = evaluateArenaResponses({
      prompt,
      responses: rawResponses,
      judgeResult,
      policy,
      feedbackByModel,
    });

    pool.recordRun({
      runId,
      conversationId,
      startedAt: state.startedAt,
      completedAt: new Date().toISOString(),
      modelIds,
      winnerModelId: evaluation.winner?.modelId || null,
      judgeUsed: Boolean(judgeResult && judgeResult.ok),
      scores: evaluation.responses.map((response) => ({
        modelId: response.modelId,
        score: response.score,
        rank: response.rank,
        status: response.status,
      })),
    });

    emit("arena-complete", { stopped: false, evaluation, prompt });
  } catch (error) {
    emit("error", { error: error.message || String(error) });
  } finally {
    activeArenaRuns.delete(runId);
    if (!res.writableEnded) res.end();
  }
}

// LUKE_AI_I2V_JOB_MANAGER_SINGLETON_V1
let imageToVideoJobManagerInstance = null;

// LUKE_AI_I2V_PROCESS_RUNNER_SINGLETON_V2
let imageToVideoProcessRunnerInstance = null;

// LUKE_AI_ASSET_REGISTRY_SINGLETON_V1
let lukeAssetRegistry = null;

function getLukeAssetRegistry() {
  if (!lukeAssetRegistry) {
    lukeAssetRegistry =
      new AssetRegistry({
        statePath:
          path.join(
            process.cwd(),
            "app",
            "runtime-state",
            "assets",
            "asset-registry.json",
          ),
      });
  }

  return lukeAssetRegistry;
}

function getImageToVideoProcessRunner() {
  if (
    imageToVideoProcessRunnerInstance === null
  ) {
    imageToVideoProcessRunnerInstance =
      new ImageToVideoProcessRunner({
        root: ROOT,
        jobManager:
          getImageToVideoJobManager(),
      });
  }

  return imageToVideoProcessRunnerInstance;
}

// LUKE_AI_I2V_STARTUP_MAINTENANCE_STATE_V1
let imageToVideoMaintenanceStatus = {
  state: "not-run",
  ranAt: null,
  plan: null,
  result: null,
  error: null,
};

function runImageToVideoStartupMaintenance() {
  if (
    imageToVideoMaintenanceStatus.state === "completed" ||
    imageToVideoMaintenanceStatus.state === "running"
  ) {
    return imageToVideoMaintenanceStatus;
  }

  imageToVideoMaintenanceStatus = {
    state: "running",
    ranAt:
      new Date().toISOString(),
    plan: null,
    result: null,
    error: null,
  };

  try {
    const manager =
      getImageToVideoJobManager();

    const jobs =
      manager.listJobs({
        limit: 200,
      });

    const plan =
      planImageToVideoCleanup({
        root: ROOT,
        jobs,
      });

    const result =
      applyImageToVideoCleanup(
        plan
      );

    imageToVideoMaintenanceStatus = {
      state: "completed",
      ranAt:
        new Date().toISOString(),

      plan: {
        removeCount:
          Array.isArray(plan.remove)
            ? plan.remove.length
            : 0,

        preserveCount:
          Array.isArray(plan.preserve)
            ? plan.preserve.length
            : 0,

        policy:
          plan.policy || null,
      },

      result: {
        removedCount:
          Number(
            result?.removedCount ||
            0
          ),
      },

      error: null,
    };

  } catch (error) {
    imageToVideoMaintenanceStatus = {
      state: "failed",
      ranAt:
        new Date().toISOString(),
      plan: null,
      result: null,

      error:
        error instanceof Error
          ? error.message
          : String(error),
    };
  }

  return imageToVideoMaintenanceStatus;
}

function getImageToVideoRecoveryStatus() {
  const manager =
    getImageToVideoJobManager();

  const jobs =
    manager.listJobs({
      limit: 200,
    });

  const recoveredJobs =
    jobs.filter(
      (job) =>
        job?.recovery?.reason ===
        "APPLICATION_RESTART" ||
        job?.error?.code ===
        "PROCESS_INTERRUPTED"
    );

  const activeJobs =
    jobs.filter(
      (job) =>
        [
          "queued",
          "running",
          "cancelling",
        ].includes(
          job.state
        )
    );

  return {
    maintenance:
      imageToVideoMaintenanceStatus,

    activeJobs,

    recoveredJobs,

    summary:
      manager.getSummary(),
  };
}

function getImageToVideoJobManager() {
  if (
    imageToVideoJobManagerInstance === null
  ) {
    imageToVideoJobManagerInstance =
      new ImageToVideoJobManager({
        statePath: path.join(
          ROOT,
          "app",
          "runtime-state",
          "image-to-video",
          "jobs.json"
        ),
        maxHistory: 200,
      });
  }

  return imageToVideoJobManagerInstance;
}

async function readImageToVideoJobBody(req) {
  const chunks = [];

  for await (const chunk of req) {
    chunks.push(
      Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk)
    );
  }

  if (chunks.length === 0) {
    return {};
  }

  const text =
    Buffer.concat(chunks)
      .toString("utf8")
      .trim();

  if (!text) {
    return {};
  }

  try {
    return JSON.parse(text);
  } catch {
    const error =
      new Error(
        "Invalid JSON request body."
      );

    error.statusCode = 400;
    throw error;
  }
}


// LUKE_AI_IMAGE_TO_VIDEO_RUNTIME_CAPABILITY_IMPORT_V2
const {
  ImageToVideoRuntimeCapabilityManager,
} = require("./image-to-video-runtime-capability-manager.cjs");

// LUKE_AI_STORAGE_RECOVERY_READINESS_CERTIFIER_IMPORT_V1
const {
  StorageRecoveryReadinessCertifier,
} = require("./storage-recovery-readiness-certifier.cjs");

// LUKE_AI_STORAGE_RECOVERY_SIMULATION_IMPORT_V1
const {
  StorageRecoverySimulationManager,
} = require("./storage-recovery-simulation-manager.cjs");

// LUKE_AI_STORAGE_RECOVERY_RUNBOOK_IMPORT_V1
const {
  StorageRecoveryRunbookManager,
} = require("./storage-recovery-runbook-manager.cjs");

// LUKE_AI_STORAGE_DISASTER_RECOVERY_IMPORT_V1
const {
  StorageDisasterRecoveryDashboard,
} = require("./storage-disaster-recovery-dashboard.cjs");

// LUKE_AI_DEEP_CLOUD_INTEGRITY_IMPORT_V1
const {
  StorageDeepCloudIntegrityManager,
} = require("./storage-deep-cloud-integrity-manager.cjs");

// LUKE_AI_STORAGE_INTEGRITY_IMPORT_V2
const {
  StorageIntegrityScanner,
} = require("./storage-integrity-scanner.cjs");

// LUKE_AI_STORAGE_ARCHIVE_RESTORE_IMPORT_V2
const {
  StorageArchiveRestoreManager,
} = require("./storage-archive-restore-manager.cjs");

// LUKE_AI_STORAGE_SAFE_ARCHIVE_IMPORT_V2
const {
  StorageSafeArchiveManager,
} = require("./storage-safe-archive-manager.cjs");

// LUKE_AI_STORAGE_LIFECYCLE_IMPORT_V2
const {
  StorageLifecycleManager,
} = require("./storage-lifecycle-manager.cjs");

// LUKE_AI_STORAGE_CAPACITY_IMPORT_V1
const {
  StorageCapacityManager,
} = require("./storage-capacity-manager.cjs");

// LUKE_AI_STORAGE_WORKLOAD_DETECTOR_IMPORT_V2
const {
  StorageWorkloadDetector,
} = require("./storage-workload-detector.cjs");

// LUKE_AI_STORAGE_POLICY_IMPORT_V2
const {
  StoragePolicyManager,
} = require("./storage-policy-manager.cjs");

// LUKE_AI_STORAGE_HEALTH_SCORER_IMPORT_V2
const {
  StorageHealthScorer,
} = require("./storage-health-scorer.cjs");

// LUKE_AI_STORAGE_AVAILABILITY_WATCHER_IMPORT_V2
const {
  StorageAvailabilityWatcher,
} = require("./storage-availability-watcher.cjs");

// LUKE_AI_UNIFIED_STORAGE_TRANSFER_QUEUE_IMPORT_V2
const {
  UnifiedStorageTransferQueue,
} = require("./unified-storage-transfer-queue.cjs");

// LUKE_AI_S3_COMPATIBLE_STORAGE_IMPORT_V2
const {
  S3CompatibleStorageAdapter,
} = require("./s3-compatible-storage-adapter.cjs");

// LUKE_AI_STORAGE_KEYCHAIN_IMPORT_V1
const {
  MacOSKeychainCredentialVault,
} = require("./macos-keychain-credential-vault.cjs");

// LUKE_AI_UNIFIED_STORAGE_PROVIDER_IMPORT_V1
const {
  UnifiedStorageProviderCore,
} = require("./unified-storage-provider-core.cjs");

// LUKE_AI_STORAGE_FOLDER_PICKER_IMPORT_V2
const {
  chooseStorageFolder,
} = require("./storage-folder-picker.cjs");

// LUKE_AI_WORK_ENVIRONMENT_INSPECTOR_IMPORT_V1
const {
  inspectWorkEnvironment,
} = require("./work-environment-inspector.cjs");
const {
  listWorkDirectory,
  readWorkFile,
  writeWorkFile,
} = require("./work-file-manager.cjs");

// LUKE_AI_WORK_ACTION_RUNNER_IMPORT_V1
const {
  getWorkTerminalSession,
  openWorkTarget,
  runReadOnlyWorkCommand,
  runTypedWorkCommand,
  runWorkFileDiff,
} = require("./work-action-runner.cjs");
const {
  assertWorkFolderGrant,
  assertChatFolderWrite,
  assertNotChatScope,
  grantWorkFolder,
  grantChatFolder,
  revokeWorkFolderGrant,
} = require("./work-folder-grants.cjs");
const { canonicaliseRoot } = require("./work-path-guard.cjs");
const { buildProjectIndex, invalidateProjectIndex, searchProjectFiles } = require("./work-project-search.cjs");
// Work agent loop: verify (A), patch (B), understand (C) and undo (D).
const { detectProjectCommands, runProjectCheck } = require("./work-command-runner.cjs");
const { runWorkScript } = require("./work-script-runner.cjs");
const { applyFilePatch } = require("./work-patch-editor.cjs");
const { repoMap, outlineFile, findSymbol, searchCode, invalidateRepoIndex } = require("./work-repo-index.cjs");
const { beginRun, snapshotFile, reviewRun, revertRun, listRuns, gitSummary } = require("./work-run-guard.cjs");
const workGithub = require("./work-github.cjs");
const chatHistory = require("./chat-history-archive.cjs");
// Speed: settings chosen from this machine, speculative decoding, and a model
// that loads from the internal disk instead of an external one.
const { planRuntimeSettings, planDraftSettings, benchmarkRunningLlm, draftArgs } = require("./llm-performance.cjs");
const modelCache = require("./model-cache.cjs");
// Two heavy loads at once is what makes a small machine swap, and a model that is
// still loading is not "resident" yet — so it is counted, and the second load waits.
const modelLoadGuard = require("./model-load-guard.cjs");
const { readOverrides: readGovernorOverrides, describeGovernorSettings, saveOverrides: saveGovernorOverrides } = require("./resource-governor-settings.cjs");
const backgroundLlm = require("./background-llm.cjs");
const backgroundModelSuggestion = require("./background-model-suggestion.cjs");

// LUKE_AI_STORAGE_DESTINATION_MANAGER_IMPORT_V2
const {
  StorageDestinationManager,
} = require("./storage-destination-manager.cjs");

// LUKE_AI_RUNTIME_ONE_CLICK_INSTALL_IMPORT_V2
const {
  RuntimeInstallQueue,
} = require("./text-runtime-installer.cjs");

// LUKE_AI_RUNTIME_AUTO_DETECTION_IMPORT_V3
const {
  detectTextRuntimes,
  createPreset:
    createTextRuntimePreset,
} = require("./text-runtime-detector.cjs");

// LUKE_AI_RUNTIME_SUPERVISOR_IMPORT_V3
const {
  TextRuntimeSupervisor,
} = require("./text-runtime-supervisor.cjs");

// serve.cjs — portable static file server + backend process manager
// Serves app/dist/, manages sd-vulkan.exe lifecycle with correct CLI flags
// serve.cjs — portable static file server + backend process manager
// Serves app/dist/, manages sd-vulkan.exe lifecycle with correct CLI flags

// LUKE_AI_ASSET_REGISTRY_IMPORT_V1
const {
  AssetRegistry,
} = require(
  "./asset-registry.cjs"
);

const http     = require("http");
const https    = require("https");
const fs       = require("fs");
const net      = require("net");
const os       = require("os");
const path     = require("path");
// One containment rule for the whole server — see path-safety.cjs.
const { isPathInside } = require("./path-safety.cjs");
const { spawn, spawnSync, execSync, exec, execFile } = require("child_process");
const { comprehensiveWebSearch } = require("../search/core");

/**
 * The last net under the process.
 *
 * Node ends the process on an uncaught exception or an unhandled rejection. In
 * a server that is answering requests, one route that threw where nothing
 * caught it was enough to close LUKE AI STUDIO down for every conversation —
 * which is exactly what POST /api/assets did. The request handler now has its
 * own catch, but a stray throw in a five-second poller, a scheduler tick or a
 * stream callback reaches none of it.
 *
 * The tradeoff is deliberate and worth stating: resuming after an uncaught
 * exception can in principle leave something half-done, which is why Node's
 * own advice is to exit. This is a single-user desktop application, the state
 * it writes goes through atomic file writes, and the alternative is the user
 * losing an in-progress session to a background poller. So it logs loudly and
 * stays up. If that ever proves wrong, the fix is to remove these two handlers
 * and nothing else depends on them.
 */
process.on("uncaughtException", (error) => {
  console.error("  [fatal-guard] Uncaught exception — the process is staying up.");
  console.error(error instanceof Error ? error.stack || error.message : String(error));
});

process.on("unhandledRejection", (reason) => {
  console.error("  [fatal-guard] Unhandled rejection — the process is staying up.");
  console.error(reason instanceof Error ? reason.stack || reason.message : String(reason));
});

// HTTP keep-alive agent for llama-server (eliminates TCP handshake per request)
const llmHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 1,
  keepAliveMsecs: 30000,
});

const HF_MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const hfModelCache = new Map();
const hfProjectorCache = new Map();

function readPort(value, fallback) {
  const port = parseInt(value, 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback;
}

const PORT_FRONTEND = readPort(process.env.PORT || process.env.FRONTEND_PORT, 1420);
const PREFERRED_BACKEND_PORT = readPort(process.env.BACKEND_PORT || process.env.SD_BACKEND_PORT, 8080);
const PREFERRED_LLM_PORT = readPort(process.env.LLM_PORT, 10086);
const PREFERRED_SPEECH_PORT = readPort(process.env.SPEECH_PORT, 10088);
const PREFERRED_TTS_PORT = readPort(process.env.TTS_PORT, 10089);

let PORT_BACKEND = PREFERRED_BACKEND_PORT;
let PORT_LLM = PREFERRED_LLM_PORT;
let PORT_SPEECH = PREFERRED_SPEECH_PORT;
let PORT_TTS = PREFERRED_TTS_PORT;

// The largest context window LUKE will start llama.cpp with.
//
// 20000 is the default because that is what the memory planner can promise on a
// laptop whose GPU is shared with everything else. An offline coding agent needs
// more than that — its own system prompt and tool schemas are a large fraction
// of 20000 before a single file is read — so the ceiling can be raised on
// purpose: LUKE_LLM_MAX_CONTEXT=65536 ./mac.sh. It is a ceiling, not a request:
// the saved or auto-planned window is still what gets loaded, and the KV cache
// cost of the larger window is the user's to measure (llama.cpp prints it as
// "KV self size" at start-up, and LUKE remembers that number).
const LLM_CONTEXT_CEILING = (() => {
  const requested = Number(process.env.LUKE_LLM_MAX_CONTEXT);
  if (!Number.isFinite(requested) || requested < 512) return 20000;
  return Math.min(262144, Math.floor(requested));
})();

// The window the batch sizes are clamped to before they reach llama.cpp.
//
// Both bounds are published on /api/llm/status so the controls in Settings can
// take their ends from here instead of keeping a copy. The Settings slider used
// to stop at 64 while the request stopped at 128, so the lowest stop showed a
// number the process would never run — the same drift the Denoise Guidance
// slider had, where the control stopped somewhere other than the request.
const LLM_BATCH_SIZE_MIN = 128;
const LLM_BATCH_SIZE_MAX = 2048;

// The ceiling on how many tokens one chat answer may ask for. doLlmChat
// clamps every request to this, and it is published on /api/llm/status so the
// controls that offer a max-tokens value — the Settings slider and the
// Workflow Builder's chat-node input — take their ceiling from here instead
// of keeping a copy. The Workflow Builder used to offer 8192 while the
// request stopped at 4096, so the top of the input showed a number the
// process would never run.
const LLM_MAX_ANSWER_TOKENS = 4096;

const MAX_JSON_BODY_BYTES = 64 * 1024 * 1024;
const SERVER_BUILD = "text-image-v1";
const ROOT    = path.join(__dirname, "..", "..");

let socialAgencyRuntime = null;
function getSocialAgencyRuntime() {
  if (!socialAgencyRuntime) {
    socialAgencyRuntime = new SocialAgencyRuntime({ root: ROOT });
    socialAgencyRuntime.setLlmClient(makeSocialAgencyLlmClient());
    // The Products tab asks which model would translate a name, so it can say
    // "no small model downloaded yet" instead of quietly borrowing the chat one.
    socialAgencyRuntime.setBackgroundModelProvider(() => makeSocialAgencyLlmClient().status());
    socialAgencyRuntime.setImageSaver(async (dataUrl, metadata) => {
      const saved = saveGeneratedOutput(dataUrl, metadata);
      return { ...saved, url: `/api/output-file?filename=${encodeURIComponent(saved.image)}`, absPath: path.join(OUTPUTS, saved.image) };
    });
    socialAgencyRuntime.setImageGenDefaultsProvider(() => ({
      model: currentSettings.model || "",
      steps: currentSettings.steps,
      cfgScale: currentSettings.cfgScale,
      sampler: currentSettings.sampler,
      width: currentSettings.width,
      height: currentSettings.height,
    }));
    // The Image API port is picked at start-up and can change (another process
    // holds 8080, or the user sets backendPort). Read it live so calendar image
    // generation — including the product-photo img2img request — always reaches
    // the backend that is actually running.
    socialAgencyRuntime.setImageBackendProvider(() => `http://127.0.0.1:${PORT_BACKEND}`);
    // NOTE: setImageToVideoJobs is wired per-request in the /api/social-agency
    // delegation below, because prepareImageToVideoJobExecution is declared
    // inside the request handler and is not visible at module scope.
  }
  return socialAgencyRuntime;
}

// LUKE_AI_WORKFLOW_BUILDER_V1 — lazy singleton for the visual AI workflow builder
let aiWorkflowRuntime = null;
function getAiWorkflowRuntime() {
  if (!aiWorkflowRuntime) {
    aiWorkflowRuntime = new AiWorkflowRuntime({ root: ROOT, maxAnswerTokens: LLM_MAX_ANSWER_TOKENS });
  }
  return aiWorkflowRuntime;
}

// Bridge between the Social Agency workflow engine and the same local llama-server
// used by Chat/generator features. The chat model still answers conversations; a
// request that says `purpose: "translate"` is handed to the smallest downloaded
// model instead, so a 9B never has to be loaded — let alone evicted by the
// governor — just to turn forty Thai product names into English labels.
let socialAgencyLlmClient = null;
let backgroundModelPolicyCache = { at: 0, value: null };

function readBackgroundModelPolicy() {
  const now = Date.now();
  if (backgroundModelPolicyCache.value && now - backgroundModelPolicyCache.at < 5000) {
    return backgroundModelPolicyCache.value;
  }
  let stored = {};
  try {
    stored = JSON.parse(
      fs.readFileSync(path.join(ROOT, "app", "config", "social-agency", "background-model.json"), "utf8")
    ) || {};
  } catch {
    stored = {};
  }
  backgroundModelPolicyCache = { at: now, value: stored };
  return stored;
}

function makeSocialAgencyLlmClient() {
  if (socialAgencyLlmClient) return socialAgencyLlmClient;
  const chatModel = {
    isReady: () => llmReady && Boolean(llmProc),
    chat: async (messages, options = {}) => {
      const body = {
        model: llmSettings.model || "local-model",
        messages,
        temperature: Number.isFinite(Number(options.temperature)) ? options.temperature : 0.7,
        max_tokens: Number(options.maxTokens) || 512,
        stream: false,
      };
      if (options.json) body.response_format = { type: "json_object" };
      const url = `http://127.0.0.1:${PORT_LLM}/v1/chat/completions`;
      try {
        const result = await withLlmSlot("agency", () => requestJson(url, body, options.timeoutMs || 300000));
        const content = result?.choices?.[0]?.message?.content;
        if (!content) throw new Error("Empty local LLM response.");
        return content;
      } catch (err) {
        if (/response_format/i.test(String(err?.message || "")) && options.json) {
          // older llama-server builds: retry without response_format and parse leniently
          const retry = await withLlmSlot("agency", () => requestJson(url, { ...body, response_format: undefined }, options.timeoutMs || 300000));
          const content = retry?.choices?.[0]?.message?.content;
          if (!content) throw new Error("Empty local LLM response.");
          return content;
        }
        throw err;
      }
    },
  };

  socialAgencyLlmClient = backgroundLlm.createBackgroundLlmClient({
    policy: () => readBackgroundModelPolicy(),
    listModels: () =>
      getLlmModels()
        .filter((model) => !model.isProjector)
        .map((model) => ({ filename: model.filename, sizeBytes: model.sizeBytes })),
    getPool: () => getTextModelPool(),
    mainClient: chatModel,
    logger: console,
  });
  return socialAgencyLlmClient;
}
const DIST    = path.join(ROOT, "app", "dist");

// "Which code am I actually serving?" — the checkout's commit, and the commit
// recorded by the last frontend build. Both are reported by /api/health so the
// UI can tell a stale bundle from a stale build instead of leaving the user to
// guess why a shipped feature is missing.
const { readSourceInfo, createSourceInfoReader } = require("./source-info.cjs");
const readRuntimeSource = createSourceInfoReader(ROOT);
// Captured ONCE, when this process boots. readRuntimeSource() is cached for
// 15s and therefore follows a `git pull` made while the app is running; if the
// checkout moved past the commit this process loaded, the backend in memory is
// old even though /api/health's source and frontend stamps look up to date.
// That is exactly the state where a new Settings panel is served but its API
// still answers 404. Report it instead of leaving the user to guess.
const PROCESS_SOURCE = readSourceInfo(ROOT);

let distBuildCache = { at: 0, value: null };
function getDistBuildInfo() {
  const now = Date.now();
  if (distBuildCache.value && now - distBuildCache.at < 15000) return distBuildCache.value;
  let value = null;
  try {
    const raw = fs.readFileSync(path.join(DIST, "build-info.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.commit === "string") {
      value = {
        commit: parsed.commit,
        shortCommit: parsed.shortCommit || parsed.commit.slice(0, 7),
        branch: parsed.branch || "",
        dirty: Boolean(parsed.dirty),
        commitDate: parsed.commitDate || "",
        builtAt: parsed.builtAt || "",
        version: parsed.version || "",
      };
    }
  } catch {
    // No build-info.json: the dist predates this feature, or was built outside
    // this repo. Either way there is nothing honest to report.
    value = null;
  }
  distBuildCache = { at: now, value };
  return value;
}
const TOOLS   = path.join(ROOT, "app", "tools");
const osPlatform = process.platform;
const BACKEND_PATHS = {
  cuda: path.join(ROOT, "app", "backend", "win", "cuda", "sd-cuda.exe"),
  vulkan: path.join(ROOT, "app", "backend", "win", "vulkan", "sd-vulkan.exe"),
  cpu: path.join(ROOT, "app", "backend", "win", "cpu", "sd-cpu.exe"),
  mac: path.join(ROOT, "app", "backend", "mac", "sd"),
  linuxCpu: path.join(ROOT, "app", "backend", "linux", "cpu", "sd-server-cpu"),
  linuxVulkan: path.join(ROOT, "app", "backend", "linux", "vulkan", "sd-server-vulkan"),
  linuxRocm: path.join(ROOT, "app", "backend", "linux", "rocm", "sd-server-rocm"),
  linuxCuda: path.join(ROOT, "app", "backend", "linux", "cuda", "sd-server-cuda"),
};
let BACKEND_PATH = "";
const backendSupportsFlags = {};
if (osPlatform === "win32") {
  let hasNvidia = false;
  try {
    execSync("nvidia-smi", { stdio: "ignore" });
    hasNvidia = true;
  } catch (_) {
    const commonPath = "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe";
    if (fs.existsSync(commonPath)) {
      hasNvidia = true;
    }
  }

  if (hasNvidia && fs.existsSync(BACKEND_PATHS.cuda)) {
    BACKEND_PATH = BACKEND_PATHS.cuda;
  } else if (fs.existsSync(BACKEND_PATHS.cpu)) {
    BACKEND_PATH = BACKEND_PATHS.cpu;
  } else {
    BACKEND_PATH = BACKEND_PATHS.vulkan;
  }
} else if (osPlatform === "darwin") {
  BACKEND_PATH = BACKEND_PATHS.mac;
} else {
  // Linux: default to Vulkan if available, otherwise CPU
  if (fs.existsSync(BACKEND_PATHS.linuxVulkan)) {
    BACKEND_PATH = BACKEND_PATHS.linuxVulkan;
  } else if (fs.existsSync(BACKEND_PATHS.linuxCpu)) {
    BACKEND_PATH = BACKEND_PATHS.linuxCpu;
  } else {
    BACKEND_PATH = BACKEND_PATHS.linuxVulkan;
  }
}
// A test that exercises a real download must not write gigabytes into the checkout
// the user is working in. The override exists so a suite can point the image models
// folder at a throwaway directory and clean it up afterwards.
const MODELS  = process.env.LUKE_AI_TEST_MODELS_DIR
  ? path.resolve(process.env.LUKE_AI_TEST_MODELS_DIR)
  : path.join(ROOT, "app", "models");
if (!fs.existsSync(MODELS)) {
  fs.mkdirSync(MODELS, { recursive: true });
}
const LLM_MODELS = path.join(ROOT, "app", "llm-models");
// Which filesystems turn --mmap into a three-minute stall, and the mmap choice
// this machine made last time. Both live in their own module so the rule can be
// tested without booting the server.
const mmapPolicy = require("./mmap-policy.cjs");
const backendInventory = require("./llm-backend-inventory.cjs");
const { chooseProjector: chooseVisionProjector } = require("./vision-projector.cjs");
const LLM_PREFS_DIR = path.join(ROOT, "app", "runtime-state");
if (!fs.existsSync(LLM_MODELS)) {
  fs.mkdirSync(LLM_MODELS, { recursive: true });
}
const CHAT_HISTORY = path.join(ROOT, "app", "chat-history");
if (!fs.existsSync(CHAT_HISTORY)) {
  fs.mkdirSync(CHAT_HISTORY, { recursive: true });
}
const LLM_BACKEND_PATHS = {
  winCuda: path.join(ROOT, "app", "llm-backend", "win", "cuda", "llama-server.exe"),
  winVulkan: path.join(ROOT, "app", "llm-backend", "win", "vulkan", "llama-server.exe"),
  winSycl: path.join(ROOT, "app", "llm-backend", "win", "sycl", "llama-server.exe"),
  winHip: path.join(ROOT, "app", "llm-backend", "win", "hip", "llama-server.exe"),
  winCpu: path.join(ROOT, "app", "llm-backend", "win", "cpu", "llama-server.exe"),
  linuxCuda: path.join(ROOT, "app", "llm-backend", "linux", "cuda", "llama-server"),
  linuxRocm: path.join(ROOT, "app", "llm-backend", "linux", "rocm", "llama-server"),
  linuxVulkan: path.join(ROOT, "app", "llm-backend", "linux", "vulkan", "llama-server"),
  linuxSycl: path.join(ROOT, "app", "llm-backend", "linux", "sycl", "llama-server"),
  linuxCpu: path.join(ROOT, "app", "llm-backend", "linux", "cpu", "llama-server"),
  macArm64: path.join(ROOT, "app", "llm-backend", "mac", "arm64", "llama-server"),
  macX64: path.join(ROOT, "app", "llm-backend", "mac", "x64", "llama-server"),
};
const LLM_CONFIG_DIR = path.join(ROOT, "app", "config");
// A read-only seed. It is tracked in git, so the app must not write it: a
// tracked file the app rewrites is a `git pull` that refuses to run on the
// user's machine. It has already happened here - the committed copy carries one
// machine's `preferredBackend: "metal"` and `lastBackendMode: "Metal GPU"`.
const LLM_MODEL_SETTINGS_PATH = path.join(LLM_CONFIG_DIR, "llm-model-settings.json");
// Where this machine's settings actually live, under the ignored runtime-state
// folder. The override lets a test aim it at a throwaway file.
const LLM_MODEL_SETTINGS_STATE_PATH = process.env.LUKE_LLM_MODEL_SETTINGS_FILE
  ? path.resolve(process.env.LUKE_LLM_MODEL_SETTINGS_FILE)
  : path.join(ROOT, "app", "runtime-state", "llm-model-settings.json");
const LLM_BENCHMARK_PATH = path.join(LLM_CONFIG_DIR, "llm-benchmarks.json");
if (!fs.existsSync(LLM_CONFIG_DIR)) {
  fs.mkdirSync(LLM_CONFIG_DIR, { recursive: true });
}
const SPEECH_MODELS = path.join(ROOT, "app", "speech-models");
if (!fs.existsSync(SPEECH_MODELS)) {
  fs.mkdirSync(SPEECH_MODELS, { recursive: true });
}
const TRANSCRIPTIONS = path.join(ROOT, "app", "transcriptions");
if (!fs.existsSync(TRANSCRIPTIONS)) {
  fs.mkdirSync(TRANSCRIPTIONS, { recursive: true });
}
const TTS_MODELS = path.join(ROOT, "app", "tts-models");
if (!fs.existsSync(TTS_MODELS)) {
  fs.mkdirSync(TTS_MODELS, { recursive: true });
}
const TTS_OUTPUTS = path.join(ROOT, "app", "tts-outputs");
const SA_PRODUCTS_DIR = path.join(ROOT, "app", "outputs", "sa-products");
// Where `POST /api/references/upload` writes reference images, and what
// `GET /api/reference-file` serves back. Named once so the writer and the
// reader cannot drift apart.
const REFERENCE_OUTPUTS = path.join(ROOT, "app", "outputs", "references");
if (!fs.existsSync(SA_PRODUCTS_DIR)) {
  fs.mkdirSync(SA_PRODUCTS_DIR, { recursive: true });
}
if (!fs.existsSync(TTS_OUTPUTS)) {
  fs.mkdirSync(TTS_OUTPUTS, { recursive: true });
}
const TTS_CACHE = path.join(ROOT, "app", "tts-cache");
if (!fs.existsSync(TTS_CACHE)) {
  fs.mkdirSync(TTS_CACHE, { recursive: true });
}
const WEB_SEARCH_CACHE = path.join(ROOT, "app", "cache", "search");
if (!fs.existsSync(WEB_SEARCH_CACHE)) {
  fs.mkdirSync(WEB_SEARCH_CACHE, { recursive: true });
}
const TTS_RUNTIME = path.join(ROOT, "app", "tts-runtime");
const TTS_WORKER = path.join(ROOT, "scripts", "workers", "tts-kokoro-worker.mjs");
const SPEECH_BACKEND_ROOT = path.join(ROOT, "app", "speech-backend");
const SPEECH_BACKEND_PATHS = {
  winVulkanCli: path.join(SPEECH_BACKEND_ROOT, "win", "vulkan", "whisper-cli.exe"),
  winVulkanServer: path.join(SPEECH_BACKEND_ROOT, "win", "vulkan", "whisper-server.exe"),
  winCpuCli: path.join(SPEECH_BACKEND_ROOT, "win", "cpu", "whisper-cli.exe"),
  winCpuServer: path.join(SPEECH_BACKEND_ROOT, "win", "cpu", "whisper-server.exe"),
  winCli: path.join(ROOT, "app", "speech-backend", "win", "whisper-cli.exe"),
  winServer: path.join(ROOT, "app", "speech-backend", "win", "whisper-server.exe"),
  linuxVulkanCli: path.join(SPEECH_BACKEND_ROOT, "linux", "vulkan", "whisper-cli"),
  linuxVulkanServer: path.join(SPEECH_BACKEND_ROOT, "linux", "vulkan", "whisper-server"),
  linuxCpuCli: path.join(SPEECH_BACKEND_ROOT, "linux", "cpu", "whisper-cli"),
  linuxCpuServer: path.join(SPEECH_BACKEND_ROOT, "linux", "cpu", "whisper-server"),
  linuxCli: path.join(ROOT, "app", "speech-backend", "linux", "whisper-cli"),
  linuxServer: path.join(ROOT, "app", "speech-backend", "linux", "whisper-server"),
  macMetalCli: path.join(SPEECH_BACKEND_ROOT, "mac", "metal", "whisper-cli"),
  macMetalServer: path.join(SPEECH_BACKEND_ROOT, "mac", "metal", "whisper-server"),
  macCpuCli: path.join(SPEECH_BACKEND_ROOT, "mac", "cpu", "whisper-cli"),
  macCpuCpp: path.join(SPEECH_BACKEND_ROOT, "mac", "cpu", "whisper-cpp"),
  macCpuMain: path.join(SPEECH_BACKEND_ROOT, "mac", "cpu", "main"),
  macCpuServer: path.join(SPEECH_BACKEND_ROOT, "mac", "cpu", "whisper-server"),
  macCli: path.join(ROOT, "app", "speech-backend", "mac", "whisper-cli"),
  macServer: path.join(ROOT, "app", "speech-backend", "mac", "whisper-server"),
};
const SPEECH_MODEL_CATALOG = [
  { id: "tiny.en", name: "Whisper Tiny English", filename: "ggml-tiny.en.bin", size: "75 MB", language: "English", recommended: false },
  { id: "tiny.en-q5_1", name: "Whisper Tiny English Q5", filename: "ggml-tiny.en-q5_1.bin", size: "31 MB", language: "English", recommended: false },
  { id: "base.en", name: "Whisper Base English", filename: "ggml-base.en.bin", size: "142 MB", language: "English", recommended: true },
  { id: "base.en-q5_1", name: "Whisper Base English Q5", filename: "ggml-base.en-q5_1.bin", size: "57 MB", language: "English", recommended: true },
  { id: "small.en", name: "Whisper Small English", filename: "ggml-small.en.bin", size: "466 MB", language: "English", recommended: false },
  { id: "small.en-q5_1", name: "Whisper Small English Q5", filename: "ggml-small.en-q5_1.bin", size: "181 MB", language: "English", recommended: false },
  { id: "tiny", name: "Whisper Tiny Multilingual", filename: "ggml-tiny.bin", size: "75 MB", language: "Multilingual", recommended: false },
  { id: "base", name: "Whisper Base Multilingual", filename: "ggml-base.bin", size: "142 MB", language: "Multilingual", recommended: false },
  { id: "base-q5_1", name: "Whisper Base Multilingual Q5", filename: "ggml-base-q5_1.bin", size: "57 MB", language: "Multilingual", recommended: false },
  { id: "small", name: "Whisper Small Multilingual", filename: "ggml-small.bin", size: "466 MB", language: "Multilingual", recommended: false },
  { id: "thai-base", name: "Whisper Base Thai / ภาษาไทย", filename: "ggml-base.bin", size: "142 MB", language: "Thai", languageCode: "th", recommended: true, notes: "Recommended starter model for Thai speech-to-text. Uses the multilingual Whisper Base weights and sets Thai as the intended language." },
  { id: "thai-small", name: "Whisper Small Thai / ภาษาไทย", filename: "ggml-small.bin", size: "466 MB", language: "Thai", languageCode: "th", recommended: true, notes: "Better Thai accuracy than Base on most recordings. Recommended for Thai meetings, voice notes, and customer audio." },
  { id: "thai-medium", name: "Whisper Medium Thai / ภาษาไทย", filename: "ggml-medium.bin", size: "1.5 GB", language: "Thai", languageCode: "th", recommended: false, notes: "Higher accuracy Thai transcription for long or noisy audio. Requires more RAM and CPU/GPU time." },
  { id: "thai-medium-q5_0", name: "Whisper Medium Thai Q5 / ภาษาไทย", filename: "ggml-medium-q5_0.bin", size: "539 MB", language: "Thai", languageCode: "th", recommended: false, notes: "Quantized Thai-capable medium model. Smaller download with good accuracy/speed balance." },
];
const TTS_MODEL_CATALOG = [
  {
    id: "kokoro-onnx-q8",
    name: "Kokoro 82M ONNX Q8",
    filename: "kokoro-onnx-q8.json",
    modelId: "onnx-community/Kokoro-82M-v1.0-ONNX",
    dtype: "q8",
    size: "Model cache managed by kokoro-js",
    format: "Kokoro ONNX",
    recommended: true,
  },
  {
    id: "kokoro-onnx-fp32",
    name: "Kokoro 82M ONNX FP32",
    filename: "kokoro-onnx-fp32.json",
    modelId: "onnx-community/Kokoro-82M-v1.0-ONNX",
    dtype: "fp32",
    size: "Model cache managed by kokoro-js",
    format: "Kokoro ONNX",
    recommended: false,
  },
];
const TTS_VOICES = [
  { id: "af_heart", name: "Heart", language: "en-us", gender: "Female", recommended: true },
  { id: "af_bella", name: "Bella", language: "en-us", gender: "Female", recommended: false },
  { id: "af_nicole", name: "Nicole", language: "en-us", gender: "Female", recommended: false },
  { id: "af_sarah", name: "Sarah", language: "en-us", gender: "Female", recommended: false },
  { id: "am_michael", name: "Michael", language: "en-us", gender: "Male", recommended: false },
  { id: "am_fenrir", name: "Fenrir", language: "en-us", gender: "Male", recommended: false },
  { id: "bf_emma", name: "Emma", language: "en-gb", gender: "Female", recommended: false },
  { id: "bm_george", name: "George", language: "en-gb", gender: "Male", recommended: false },
];
const OPENVINO_MODELS = path.join(ROOT, "app", "openvino-models");
if (!fs.existsSync(OPENVINO_MODELS)) {
  fs.mkdirSync(OPENVINO_MODELS, { recursive: true });
}
const OUTPUTS = path.join(ROOT, "app", "outputs");
if (!fs.existsSync(OUTPUTS)) {
  fs.mkdirSync(OUTPUTS, { recursive: true });
}

const OPENVINO_NPU_MODELS = [
  {
    id: "lcm-dreamshaper-v7-fp16",
    name: "LCM DreamShaper v7 FP16",
    repo: "OpenVINO/LCM_Dreamshaper_v7-fp16-ov",
    folder: "LCM_Dreamshaper_v7-fp16-ov",
    approxSize: "2.0 GB",
    resolution: "512x512",
    notes: "OpenVINO LCM image model. Uses CPU text encoder, NPU UNet, and GPU or CPU VAE decoder.",
  },
];

// ── Backend process state ─────────────────────────────────────────────────────
let backendProc  = null;
let backendProcSeq = 0;
let backendReady = false;
// The image backend starts empty and only loads a model when one is asked for.
// Counting "a model is configured" as "a model is in memory" used to shrink the
// text context to 8192 even though nothing else was loaded, so the resident
// size is tracked from the backend's own load messages instead.
let imageModelResidentBytes = 0;
// A model that is still being read, converted and copied to the GPU is already
// holding the memory it will need. Counting it only once it answers is how SDXL
// spent 825 s loading while a 9B model was started on top of it.
let imageModelLoadingBytes = 0;
let llmModelLoadingBytes = 0;
let backendError = null;
let openvinoProc = null;
let openvinoReady = false;
let openvinoError = null;
let openvinoPort = null;
let openvinoModel = null;
let openvinoWidth = null;
let openvinoHeight = null;
let llmProc = null;
let llmProcSeq = 0;
let llmReady = false;
let llmError = null;
// The lines llama.cpp complained about, earliest first, and a fallback tail for
// when it failed without ever saying "error" on its own line.
let llmErrorLines = [];
let llmErrorTail = "";
/**
 * What the model load is doing right now, so the screen is not a spinner that
 * says nothing for a quarter of an hour.
 *
 * A load tries every backend with two profiles each, and every one of those is
 * allowed six minutes on CPU. Four attempts is twenty-four minutes of silence,
 * which is indistinguishable from hung — so the attempt is reported, the last
 * thing llama.cpp said is kept, and the whole load is given a budget.
 */
let llmLoadProgress = null;
const LLM_LOAD_BUDGET_MS = 20 * 60 * 1000;

function beginLlmLoadProgress(model, attempts) {
  const now = Date.now();
  llmLoadProgress = {
    model,
    attempts,
    attempt: 0,
    backend: "",
    binary: "",
    profile: "",
    stage: "starting",
    startedAt: now,
    deadline: now + LLM_LOAD_BUDGET_MS,
    lastOutputAt: now,
    waitedMs: 0,
    tail: "",
  };
}

function noteLlmLoadAttempt({ backend, binary, profile }) {
  if (!llmLoadProgress) return;
  const now = Date.now();
  llmLoadProgress.attempt += 1;
  llmLoadProgress.backend = String(backend || "");
  llmLoadProgress.binary = String(binary || "");
  llmLoadProgress.profile = String(profile || "");
  llmLoadProgress.stage = "starting";
  llmLoadProgress.lastOutputAt = now;
  llmLoadProgress.tail = "";
}

/**
 * Remember what llama.cpp said when it could not load.
 *
 * The first complaints are the ones worth keeping: its last line is always the
 * sign-off ("exiting due to model loading error"), and that was all the user
 * used to see because each matching chunk overwrote the one before it.
 */
function rememberLlmError(output) {
  llmErrorTail = `${llmErrorTail}${output}`.slice(-1200);
  llmErrorLines = appendErrorLines(llmErrorLines, output, { limit: LLM_ERROR_LIMIT });
  llmError = llmErrorLines.length > 0 ? llmErrorLines.join("\n") : llmErrorTail.trim();
}

function noteLlmLoadOutput(output) {
  if (!llmLoadProgress) return;
  llmLoadProgress.stage = "loading";
  llmLoadProgress.lastOutputAt = Date.now();
  llmLoadProgress.tail = `${llmLoadProgress.tail}${output}`.slice(-800);
}

/** What /api/llm/status reports while a load is under way. */
function describeLlmLoad() {
  if (!llmLoadProgress) return null;
  const now = Date.now();
  const lines = llmLoadProgress.tail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return {
    model: llmLoadProgress.model,
    attempt: llmLoadProgress.attempt,
    attempts: llmLoadProgress.attempts,
    backend: llmLoadProgress.backend,
    binary: llmLoadProgress.binary,
    profile: llmLoadProgress.profile,
    stage: llmLoadProgress.stage,
    elapsedMs: now - llmLoadProgress.startedAt,
    remainingMs: Math.max(0, llmLoadProgress.deadline - now),
    silentForMs: now - llmLoadProgress.lastOutputAt,
    lastLine: lines[lines.length - 1] || "",
  };
}
// What the last model load cost, and whether this attempt already said what the
// next one will cost. See model-load-outlook.cjs.
let lastLlmLoadOutlook = null;
let lastLlmLoadReport = null;
let llmLoadOutlookPrinted = false;
// Whether the last load read a cache copy rather than the model's own volume —
// the difference between "this will be slow every launch" and "this is fast now".
let lastLlmLoadCached = false;
// A copy onto the internal disk takes minutes, and the POST that starts it only
// answers when it is finished. The screen needs a number before that, so the
// progress lives here and /api/model-cache/status publishes it.
let cacheCopyJob = null;
let llmOperationQueue = Promise.resolve();
let speechReady = false;
let speechError = null;
let speechOperationQueue = Promise.resolve();
let speechSettings = {
  model: null,
  language: "auto",
  threads: Math.max(1, Math.min(8, os.cpus().length || 4)),
  backendPreference: "auto",
  backendBinary: "",
  backendMode: "",
};
let speechTranscriptionState = {
  active: false,
  phase: "",
  progress: 0,
  model: "",
  filename: "",
};
let ttsReady = false;
let ttsError = null;
let ttsOperationQueue = Promise.resolve();
let ttsSettings = {
  model: null,
  voice: "af_heart",
  speed: 1,
  dtype: "q8",
  backendMode: "Kokoro ONNX",
};
let ttsGenerationState = {
  active: false,
  phase: "",
  progress: 0,
  model: "",
  voice: "",
  output: "",
};

function modelName(value) {
  return path.basename(String(value || ""));
}

/**
 * Every runtime that currently holds a model in memory.
 * Image, text, speech, TTS and the arena pool can all be resident at once.
 */
function getActiveRuntimes() {
  const runtimes = [];

  if ((backendReady || backendProc || openvinoReady || openvinoProc) && currentSettings.model) {
    runtimes.push({
      type: "image",
      label: "Image",
      model: modelName(currentSettings.model),
      port: PORT_BACKEND,
      ready: Boolean(backendReady || openvinoReady),
    });
  }

  if ((llmReady || llmProc) && llmSettings.model) {
    runtimes.push({
      type: "text",
      label: "Text",
      model: modelName(llmSettings.model),
      port: PORT_LLM,
      ready: Boolean(llmReady),
    });
  }

  if (speechReady && speechSettings.model) {
    runtimes.push({
      type: "speech",
      label: "Speech",
      model: modelName(speechSettings.model),
      port: PORT_SPEECH,
      ready: Boolean(speechReady),
    });
  }

  if (ttsReady && ttsSettings.model) {
    runtimes.push({
      type: "tts",
      label: "TTS",
      model: modelName(ttsSettings.model),
      port: PORT_TTS,
      ready: Boolean(ttsReady),
    });
  }

  if (textModelPoolInstance) {
    for (const instance of textModelPoolInstance.instances.values()) {
      runtimes.push({
        type: "arena",
        label: "Arena",
        model: modelName(instance.modelId),
        port: instance.port,
        ready: instance.status === "ready",
      });
    }
  }

  return runtimes;
}

function getActiveHeavyRuntime() {
  return (
    getActiveRuntimes().find((runtime) => runtime.type === "image") ||
    getActiveRuntimes().find((runtime) => runtime.type === "text") ||
    null
  );
}

/**
 * Concurrency is allowed: LUKE AI STUDIO keeps every runtime resident and only
 * warns when several heavy models share the same memory pool. Loading never
 * stops another runtime and never kills a model the user is using.
 */
function describeRuntimeConcurrency(targetType, targetModel) {
  const targetName = modelName(targetModel);
  const others = getActiveRuntimes().filter(
    (runtime) => !(runtime.type === targetType && runtime.model === targetName)
  );

  if (others.length === 0) {
    return { concurrent: false, activeRuntimes: [], warnings: [] };
  }

  const heavyCount = others.filter(
    (runtime) => runtime.type === "image" || runtime.type === "text" || runtime.type === "arena"
  ).length;

  const warnings = [];
  if (heavyCount >= 2) {
    warnings.push({
      code: "MULTIPLE_HEAVY_MODELS",
      severity: "info",
      message:
        `${others.map((runtime) => `${runtime.label} · ${runtime.model}`).join(", ")} ` +
        `and "${targetName}" are loaded at the same time. Generation may be slower ` +
        `and uses more memory; unload a model from AI Library if it becomes unstable.`,
    });
  }

  return { concurrent: true, activeRuntimes: others, warnings };
}

/**
 * Automatic memory budget.
 *
 * Concurrent loading is allowed, but a model that cannot fit is refused
 * instead of crashing llama.cpp or the image backend. `warnRatio` only warns,
 * `blockRatio` (1 = the whole memory pool) stops the load with a clear reason.
 */
function readModelMemoryBudget() {
  try {
    const stored = JSON.parse(
      fs.readFileSync(
        path.join(ROOT, "app", "config", "text-chat", "model-memory-budget.json"),
        "utf8"
      )
    );
    return stored && typeof stored === "object" ? stored : {};
  } catch (_) {
    return {};
  }
}

function directorySizeBytes(dirPath, depth = 0) {
  if (depth > 4) return 0;
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const entryPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) total += directorySizeBytes(entryPath, depth + 1);
      else if (entry.isFile()) total += fs.statSync(entryPath).size;
    }
  } catch (_) {}
  return total;
}

function estimateModelBytes(modelPath) {
  if (!modelPath) return 0;
  try {
    const stats = fs.statSync(modelPath);
    if (stats.isFile()) return stats.size;
    if (stats.isDirectory()) return directorySizeBytes(modelPath);
  } catch (_) {}
  return 0;
}

/**
 * How many bytes an image model actually holds in memory.
 *
 * A single checkpoint is its own size. A multi-file set is **all three** files —
 * the diffusion model, its VAE and its text encoder are resident together. The
 * pre-flight budget has counted the set since it was written; this accounting did
 * not, so after loading Z-Image the app reported 3.9 GB in use while 6.7 GB was.
 *
 * That number is not decoration: it is what `makeRoomForLoad` reads when deciding
 * whether a chat model can be loaded next to the image model. Under-reporting it by
 * a third means the app says there is room when there is not, and the failure lands
 * as an out-of-memory kill partway through a generation instead of a clear refusal.
 */
function estimateImageModelBytes(modelPath) {
  const own = estimateModelBytes(modelPath);
  if (!modelPath) return 0;
  const set = resolveModelSet(path.basename(String(modelPath)));
  if (!set || !set.complete) return own;
  // Use the resolver's own total, which measures by name inside MODELS. The path
  // passed in may be the cache copy, whose folder name is a hash.
  return Math.max(own, set.totalBytes);
}

/**
 * What "loaded models" is made of, one entry per thing holding memory.
 *
 * The library card printed a single 13.71 GB with no way to tell whether that
 * was the chat model, the image model, or both — and "which one do I unload" is
 * the only question the number raises. The names come from whatever is actually
 * resident, so the answer is the one the machine would give.
 */
function residentModelBreakdown() {
  const parts = [];
  const imageBytes = Number(imageModelResidentBytes) || 0;
  if (imageBytes > 0) {
    parts.push({
      kind: "image",
      label: path.basename(String(currentSettings?.model || "")) || "the image model",
      bytes: imageBytes,
    });
  }
  // In-flight loads: not answering yet, but the bytes are already spoken for.
  const imageLoadingBytes = Number(imageModelLoadingBytes) || 0;
  if (imageLoadingBytes > 0) {
    parts.push({ kind: "image-loading", label: "an image model that is still loading", bytes: imageLoadingBytes });
  }
  const textLoadingBytes = Number(llmModelLoadingBytes) || 0;
  if (textLoadingBytes > 0) {
    parts.push({ kind: "text-loading", label: "the text model that is still loading", bytes: textLoadingBytes });
  }
  if ((llmReady || llmProc) && llmSettings.model) {
    const name = path.basename(String(llmSettings.model));
    parts.push({ kind: "text", label: name, bytes: estimateModelBytes(path.join(LLM_MODELS, name)) });
  }
  if (textModelPoolInstance) {
    for (const instance of textModelPoolInstance.instances.values()) {
      const size = Number(instance.sizeBytes) || 0;
      if (size > 0) {
        parts.push({ kind: "arena", label: String(instance.model || instance.modelId || "an Arena model"), bytes: size });
      }
    }
  }
  return parts.filter((part) => part.bytes > 0);
}

function residentHeavyModelBytes() {
  return residentModelBreakdown().reduce((sum, part) => sum + part.bytes, 0);
}

function evaluateModelMemoryBudget({ targetPaths = [], targetType = "", gpuLayers = null, ignoreKinds = [] } = {}) {
  const budget = readModelMemoryBudget();
  const empty = {
    enabled: budget.enabled !== false,
    ok: true,
    warnings: [],
    blocking: null,
    estimateGb: 0,
    availableGb: 0,
    freeRamGb: 0,
    totalRamGb: 0,
    residentGb: 0,
    pressureRatio: 0,
    poolGb: 0,
    workingSetGb: 0,
    measuredWorkingSetGb: 0,
    maxModelGb: 0,
    gpu: null,
    unifiedMemory: false,
  };

  if (budget.enabled === false) return { ...empty, enabled: false };

  const system = budget.system || {};
  const gpuConfig = budget.gpu || {};
  const calibrationConfig = budget.calibration || {};
  const reserveGb = Number(system.reserveGb ?? 2);
  const overheadRatio = Number(system.contextOverheadRatio ?? 0.15);
  // Every running backend also needs KV cache, compute buffers and metal
  // residency on top of its weights. That cost is roughly constant per process,
  // so it is charged per model instead of as a percentage of the file size.
  const perModelOverheadGb = Number(system.perModelOverheadGb ?? 0.6);
  const warnRatio = Number(system.warnRatio ?? 0.85);
  const blockRatio = Number(system.blockRatio ?? 1);

  const targetList = Array.isArray(targetPaths) ? targetPaths : [targetPaths];
  const targetBytes = targetList.reduce((sum, entry) => sum + estimateModelBytes(entry), 0);
  // `ignoreKinds` is how a load says "this model is being replaced, its memory is
  // mine" without pretending it is not there. Loading image model B on top of
  // image model A used to charge all of A (7.04 GB on an 18 GB Mac) against B and
  // refuse a load that would have fit the moment A was killed.
  const ignore = new Set((Array.isArray(ignoreKinds) ? ignoreKinds : []).map(String));
  const replacedEngineBytes = ignore.size > 0
    ? residentModelBreakdown()
        .filter((part) => ignore.has(String(part.kind)))
        .reduce((sum, part) => sum + part.bytes, 0)
    : 0;
  const residentBytes = Math.max(0, residentHeavyModelBytes() - replacedEngineBytes);

  const totalRamBytes = os.totalmem();
  const reserveBytes = reserveGb * 1024 ** 3;
  // Extra margin learned from previous out-of-memory crashes.
  const calibrationBytes = memoryCalibration.penaltyGb(calibrationConfig) * 1024 ** 3;

  // How much memory the models may share. The naive answer is "all the RAM",
  // but a unified-memory GPU can only address part of it: Metal prints
  // recommendedMaxWorkingSetSize (e.g. 14.3 GB on an 18 GB M3 Pro). Loading
  // beyond that number is what produced the Insufficient Memory crashes, so the
  // measured working set — when we know it — is the pool, not os.totalmem().
  const totalRamGbRaw = totalRamBytes / 1024 ** 3;
  const measuredWorkingSetGb = memoryCalibration.workingSetGb();
  const fallbackWorkingSetGb = totalRamGbRaw * Number(gpuConfig.unifiedWorkingSetRatio ?? 0.78);
  const workingSetGb = measuredWorkingSetGb > 0 ? measuredWorkingSetGb : fallbackWorkingSetGb;
  const learningUnified = measuredWorkingSetGb > 0;

  let gpuInfo = null;
  try {
    gpuInfo = gpuLayers === 0 ? null : getGpuInfo();
  } catch (_) {
    gpuInfo = null;
  }
  const vramGb = gpuInfo ? Number(gpuInfo.vram_gb) || 0 : 0;
  // Unified memory: the GPU and the CPU share one pool, so the RAM numbers
  // already describe the GPU budget and checking both would double count.
  // Metal prints its working set during start-up; seeing that line is proof
  // enough that the pool is shared.
  const unifiedMemory =
    learningUnified ||
    gpuInfo?.unified === true ||
    (process.platform === "darwin" && vramGb > 0 && vramGb >= totalRamGbRaw * 0.9);

  // With a measured working set the operating system's own needs are already
  // priced in by the driver, so the reserve is only applied to the fallback.
  const poolBytes = unifiedMemory
    ? Math.max(0, workingSetGb * 1024 ** 3 - calibrationBytes - (learningUnified ? 0 : reserveBytes))
    : Math.max(0, totalRamBytes - reserveBytes - calibrationBytes);

  // What the pool was measured against. On unified memory that is the driver's
  // working set; on a discrete GPU or a CPU-only box there is no such ceiling —
  // system RAM *is* the pool, minus the reserve. Reporting the unified figure
  // there was wrong twice over: it printed a ceiling the machine does not have
  // (78 % of RAM on a box where 100 % is addressable), and it made the pool look
  // larger than the set it came from — 14.00 GB of a "12.48 GB working set" on a
  // 16 GB runner. That is what test-memory-pool-explained.cjs has been failing
  // on, on main, for every merge since the test was written.
  const poolBasisGb = unifiedMemory
    ? (poolBytes + calibrationBytes) / 1024 ** 3 + (learningUnified ? 0 : reserveGb)
    : (poolBytes + calibrationBytes + reserveBytes) / 1024 ** 3;

  // On macOS most RAM is used by the file cache, so os.freemem() looks almost
  // empty all the time. "Available" is measured against what the models we know
  // about already hold, which is what actually matters for a new load.
  const availableBytes = Math.max(0, poolBytes - residentBytes);
  const requiredBytes =
    targetBytes + targetBytes * overheadRatio + perModelOverheadGb * targetList.length * 1024 ** 3;

  const totalRamGb = Number((totalRamBytes / 1024 ** 3).toFixed(2));
  const freeRamGb = Number((os.freemem() / 1024 ** 3).toFixed(2));
  const availableGb = Number((availableBytes / 1024 ** 3).toFixed(2));
  const requiredGb = Number((requiredBytes / 1024 ** 3).toFixed(2));
  const residentGb = Number((residentBytes / 1024 ** 3).toFixed(2));

  const warnings = [];
  let blocking = null;

  // A status query has no model to load: report the numbers without judging.
  if (targetBytes > 0 && requiredBytes > availableBytes * blockRatio) {
    blocking = {
      code: "SYSTEM_MEMORY_BUDGET_EXCEEDED",
      message:
        `Not enough memory to load this model. Its weights and context need about ` +
        `${requiredGb} GB but only about ${availableGb} GB is available while ` +
        `${residentGb} GB is already loaded (${totalRamGb} GB total). ` +
        `Unload a model in AI Library and try again.`,
    };
  } else if (targetBytes > 0 && availableBytes > 0 && requiredBytes > availableBytes * warnRatio) {
    warnings.push({
      code: "SYSTEM_MEMORY_BUDGET",
      severity: "warning",
      message:
        `Memory is getting tight: this model needs about ${requiredGb} GB and only ` +
        `about ${availableGb} GB is available while ${residentGb} GB is already loaded. ` +
        `Loading continues, but generation may be slow.`,
    });
  }

  let gpu = null;

  if (gpuInfo && vramGb > 0) {
    const margin = Number(gpuConfig.safetyMarginGb ?? 0.8);
    const marginBytes = margin * 1024 ** 3;
    const vramAvailableBytes = Math.max(0, vramGb * 1024 ** 3 - residentBytes - marginBytes);
    const vramRequiredBytes = unifiedMemory
      ? requiredBytes
      : targetBytes + targetBytes * overheadRatio;
    gpu = {
      name: gpuInfo.name || "GPU",
      totalGb: Number(vramGb.toFixed(2)),
      requiredGb: Number((vramRequiredBytes / 1024 ** 3).toFixed(2)),
      availableGb: Number((vramAvailableBytes / 1024 ** 3).toFixed(2)),
      residentGb: Number((residentBytes / 1024 ** 3).toFixed(2)),
      unified: unifiedMemory,
    };

    if (!unifiedMemory && targetBytes > 0) {
      if (vramRequiredBytes > vramAvailableBytes * Number(gpuConfig.blockRatio ?? 1)) {
        blocking = {
          code: "GPU_MEMORY_BUDGET_EXCEEDED",
          message:
            `Not enough GPU memory: this load needs about ${gpu.requiredGb} GB of VRAM ` +
            `but only about ${gpu.availableGb} GB is free on ${gpu.name} ` +
            `(${vramGb.toFixed(1)} GB). Reduce GPU layers, run on CPU, or unload another model.`,
        };
      } else if (vramAvailableBytes > 0 && vramRequiredBytes > vramAvailableBytes * Number(gpuConfig.warnRatio ?? 0.85)) {
        warnings.push({
          code: "GPU_MEMORY_BUDGET",
          severity: "warning",
          message:
            `GPU memory is getting tight: about ${gpu.requiredGb} GB of the ` +
            `${gpu.availableGb} GB still free on ${gpu.name} will be used. ` +
            `Loading continues, but it may slow down.`,
        });
      }
    }
  }

  // Pressure advisory for the AI Library card: warn before the next load is
  // actually refused, so the user can unload something in time.
  let pressureRatio = 0;
  if (targetBytes === 0) {
    // One pool, not two. This block used to recompute the pool as total RAM
    // minus the reserve, while the budget a load is actually refused against is
    // the unified working set minus that same reserve — so the card said
    // "13.71 GB of the 16 GB usable pool (86%)" three lines above "model budget
    // 12.04 GB", and the percentage was measured against a number the loader
    // never uses.
    const poolGb = Number((poolBytes / 1024 ** 3).toFixed(2));
    pressureRatio = poolBytes > 0 ? Number((residentBytes / poolBytes).toFixed(2)) : 0;
    const percent = Math.round(pressureRatio * 100);
    const overGb = Number(Math.max(0, (residentBytes - poolBytes) / 1024 ** 3).toFixed(2));
    if (residentBytes > 0 && pressureRatio >= blockRatio) {
      warnings.push({
        code: "MODEL_MEMORY_PRESSURE",
        severity: "danger",
        message:
          `Loaded models already use ${residentGb} GB of the ${poolGb} GB this machine gives them (${percent}%). ` +
          `That is ${overGb} GB past the budget, so macOS is compressing memory to keep them running — ` +
          `another model will be refused unless you unload one in AI Library.`,
      });
    } else if (residentBytes > 0 && pressureRatio >= warnRatio) {
      warnings.push({
        code: "MODEL_MEMORY_PRESSURE",
        severity: "warning",
        message:
          `Loaded models use ${residentGb} GB of the ${poolGb} GB this machine gives them (${percent}%). ` +
          `Only about ${availableGb} GB is left, so a large model may not fit.`,
      });
    }
  }

  return {
    enabled: true,
    ok: !blocking,
    warnings,
    blocking,
    targetType,
    estimateGb: requiredGb,
    availableGb,
    residentGb,
    freeRamGb,
    totalRamGb,
    pressureRatio,
    poolGb: Number((poolBytes / 1024 ** 3).toFixed(2)),
    // The set the pool was measured against, whatever kind of memory this is.
    // Kept under the same name because the AI Library card and its suite both
    // read it as "the ceiling the pool came from".
    workingSetGb: Number(poolBasisGb.toFixed(2)),
    measuredWorkingSetGb: Number(measuredWorkingSetGb.toFixed(2)),
    // How that pool was arrived at, so the card can justify the number in the
    // same breath it prints it — 12.04 GB out of an 18 GB machine is not a
    // number anyone can check by looking at it.
    poolDetail: {
      source: measuredWorkingSetGb > 0 ? "measured" : "estimated",
      totalRamGb,
      workingSetGb: Number(poolBasisGb.toFixed(2)),
      // The ratio only describes a unified-memory estimate; on discrete or CPU
      // memory there is no ratio, the pool is RAM minus the reserve.
      ratio: !unifiedMemory ? null : (measuredWorkingSetGb > 0 ? null : Number(gpuConfig.unifiedWorkingSetRatio ?? 0.78)),
      reserveGb: learningUnified ? 0 : reserveGb,
      calibrationGb: Number((calibrationBytes / 1024 ** 3).toFixed(2)),
      unified: unifiedMemory,
      overBudgetGb: Number(Math.max(0, (residentBytes - poolBytes) / 1024 ** 3).toFixed(2)),
    },
    // Which models the resident figure is made of, largest first.
    resident: residentModelBreakdown()
      .map((part) => ({ kind: part.kind, label: part.label, gb: Number((part.bytes / 1024 ** 3).toFixed(2)) }))
      .sort((a, b) => b.gb - a.gb),
    // Largest model that still fits: available = size * (1 + overhead) + fixed.
    maxModelGb: Number(
      (Math.max(0, availableBytes - perModelOverheadGb * 1024 ** 3) / (1 + overheadRatio) / 1024 ** 3).toFixed(2)
    ),
    gpu,
    unifiedMemory,
  };
}

function assertNoOtherActiveRuntime(targetType, targetModel) {
  // Kept for compatibility with older call sites — concurrency is now allowed.
  return describeRuntimeConcurrency(targetType, targetModel);
}

function jsonErrorStatus(err) {
  return Number(err?.statusCode) || (err?.code === "MODEL_ALREADY_ACTIVE" ? 409 : 500);
}
let llmSettings = {
  model: null,
  threads: Math.max(1, Math.min(16, os.cpus().length || 4)),
  contextSize: 4096,
  gpuLayers: -1,
  backendMode: "",
  backendBinary: "",
  supportsVision: false,
  visionMode: "none",
  visionStatus: "Projector not loaded",
  flashAttn: true,
  cacheTypeK: "q8_0",
  cacheTypeV: "q8_0",
  mlock: false,
  mmap: true,
  cachePrompt: true,
  defragThold: 0.1,
  batchSize: 512,
  ubatchSize: 512,
  performanceProfile: "balanced",
  // Filled in at every model start: whether --jinja made it onto the command
  // line, which is what decides if an agent can call a tool at all.
  toolCalling: false,
};

// The preference used to die with the process: every boot reset mmap to true and
// a user who had turned it off got the slow path back with nothing on screen.
{
  const saved = mmapPolicy.readPrefs(LLM_PREFS_DIR);
  if (typeof saved.mmap === "boolean") llmSettings.mmap = saved.mmap;
  if (typeof saved.mlock === "boolean") llmSettings.mlock = saved.mlock;
}

// The model this machine used last, remembered without loading anything. With
// no name at boot, /api/llm/status had nothing to decide about and answered an
// empty mmap block — so Settings could not warn about a volume until after the
// user had already started the load that stalled.
{
  const savedModel = getPersistedLlmModelSettings().lastModel;
  if (!llmSettings.model && typeof savedModel === "string" && savedModel.trim()) {
    llmSettings.model = path.basename(savedModel.trim());
  }
}

/**
 * The rule lives in mmap-policy.cjs, mount table and all, because the Arena pool
 * spawns its own llama-server and has to give the same answer. Keeping a second
 * copy here is how the pool ended up with an unconditional --mmap.
 */
function decideMmapForModel(requestedMmap, modelPath) {
  return mmapPolicy.decideForPath(requestedMmap, modelPath);
}

/**
 * The mmap story for the model that is selected now: what was asked for, what
 * would run (or did run), why, and on which filesystem. /api/llm/status
 * publishes it so Settings can say "the volume overruled this" instead of
 * showing a toggle that no longer describes the process.
 */
function describeMmap() {
  const model = llmSettings.model || "";
  const requested = llmSettings.mmap !== false;
  if (!model) {
    return { model: "", requested, effective: requested, reason: "", filesystem: "", loaded: false };
  }
  if (llmReady && lastMmapDecision && lastMmapDecision.model === model) return lastMmapDecision;
  const modelPath = path.join(LLM_MODELS, model);
  const filesystem = mmapPolicy.filesystemTypeForPath(mmapPolicy.mountTableText(), modelPath);
  const preview = mmapPolicy.decideMmap(requested, filesystem);
  return {
    model,
    requested,
    effective: preview.mmap,
    reason: preview.reason,
    filesystem,
    loaded: false,
  };
}

/**
 * Every llama-server alive on this machine: the two this process owns, plus any
 * left behind by an earlier run. `ps | grep llama-server` was the only way to
 * ask this, and it cannot tell "mine" from "stale".
 */
function listSystemLlamaBackends() {
  try {
    const output = execSync("ps -ax -o pid=,command=", { encoding: "utf8", timeout: 4000 });
    return output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("llama-server"))
      .map((line) => {
        const match = /^(\d+)\s+(.*)$/.exec(line);
        return match ? { pid: Number(match[1]), command: match[2] } : null;
      })
      .filter(Boolean);
  } catch {
    return []; // no process list: the tracked half still answers
  }
}

function trackedBackends() {
  const tracked = [];
  if (llmProc) {
    let alive = false;
    try {
      process.kill(llmProc.pid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    tracked.push({
      owner: "chat",
      label: "Chat / Work model",
      pid: llmProc.pid || null,
      alive,
      port: PORT_LLM,
      model: path.basename(String(llmSettings.model || "")),
      ready: llmReady,
      startedAt: llmStartedAt ? new Date(llmStartedAt).toISOString() : null,
      mmapFlag: lastMmapDecision ? (lastMmapDecision.effective ? "--mmap" : "--no-mmap") : llmSettings.mmap ? "--mmap" : "--no-mmap",
      contextSize: llmSettings.contextSize,
      gpuLayers: llmSettings.gpuLayers,
      backendMode: llmSettings.backendMode,
    });
  }
  if (textModelPoolInstance) {
    for (const instance of textModelPoolInstance.instances.values()) {
      let alive = false;
      try {
        process.kill(instance.child.pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      tracked.push({
        owner: "arena",
        label: "Arena pool",
        pid: instance.child.pid || null,
        alive,
        port: instance.port,
        model: instance.modelId,
        ready: instance.status === "ready",
        startedAt: instance.startedAt || null,
        mmapFlag: instance.mmap === false ? "--no-mmap" : "--mmap",
        contextSize: instance.contextSize,
        gpuLayers: instance.gpuLayers,
        backendMode: instance.backendMode,
      });
    }
  }
  return tracked;
}

function describeBackends() {
  return backendInventory.inventory({
    tracked: trackedBackends(),
    system: listSystemLlamaBackends(),
  });
}

function runExclusiveLlmOperation(operation) {
  const run = llmOperationQueue.catch(() => {}).then(operation);
  llmOperationQueue = run.catch(() => {});
  return run;
}
let backendLoadState = {
  active: false,
  phase: "",
  progress: 0,
  current: 0,
  total: 0,
  speed: "",
  model: "",
  backendMode: "",
  backendBinary: "",
  device: "",
};
let backendUnloadState = {
  active: false,
  phase: "",
  progress: 0,
};
let currentSettings = {
  model:    null,
  steps:    20,
  cfgScale: 7.0,
  sampler:  "euler_a",
  threads:  8,
  useGpu:   true,
  backendType: "auto",
  vaeTiling: true,
  vaeOnCpu:  false,
  flashAttn: true,
  width: 512,
  height: 512,
};

// The keys that genuinely require unloading and reloading the model.
//
// `steps`, `cfgScale`, `sampler`, `width` and `height` were on this list, which
// meant every quality-preset change and every shape change — both of which write
// those values — counted as a backend difference. Pressing Generate then called
// startServer(), which kills the process and reloads a multi-gigabyte
// checkpoint: minutes of waiting to change a number one request already carries.
// They travel per request in the /sdapi/v1 body (see image-quality.cjs), so they
// do not belong here. What remains really is process-level: which model is
// resident, how it was loaded, and how much memory it was given.
const BACKEND_RESTART_SETTING_KEYS = [
  "model",
  "threads",
  "useGpu",
  "backendType",
  "vaeTiling",
  "vaeOnCpu",
  "flashAttn",
];

function normalizeBackendSettingValue(key, value) {
  if (value === undefined || value === null) return value;
  if (key === "model") return path.resolve(String(value));
  if (["steps", "threads", "width", "height"].includes(key)) return parseInt(value);
  if (key === "cfgScale") return Math.round(parseFloat(value) * 1000) / 1000;
  if (["useGpu", "vaeTiling", "vaeOnCpu", "flashAttn"].includes(key)) return Boolean(value);
  return String(value);
}

function backendSettingsMatch(current, requested) {
  return BACKEND_RESTART_SETTING_KEYS.every((key) => (
    normalizeBackendSettingValue(key, current[key]) === normalizeBackendSettingValue(key, requested[key])
  ));
}

function appleNpuRuntimeMatches(current, requested) {
  return normalizeBackendSettingValue("model", current.model) === normalizeBackendSettingValue("model", requested.model) &&
    current.backendType === "apple-npu" &&
    requested.backendType === "apple-npu" &&
    normalizeBackendSettingValue("useGpu", current.useGpu) === normalizeBackendSettingValue("useGpu", requested.useGpu) &&
    normalizeBackendSettingValue("width", current.width || 512) === normalizeBackendSettingValue("width", requested.width || 512) &&
    normalizeBackendSettingValue("height", current.height || 512) === normalizeBackendSettingValue("height", requested.height || 512);
}

function setBackendLoadStage(phase, progress, extra = {}) {
  if (backendReady) return;
  backendLoadState = {
    ...backendLoadState,
    active: true,
    phase,
    progress: Math.max(backendLoadState.progress || 0, Math.min(99, progress)),
    ...extra,
  };
}

function updateCoreMLLoadProgress(output) {
  if (currentSettings.backendType !== "apple-npu" || backendReady) return;
  const cleanOutput = stripAnsi(output);

  if (cleanOutput.includes("Loading PyTorch reference configuration")) {
    setBackendLoadStage("Loading PyTorch reference configuration...", 8);
  }

  const pipelineMatch = cleanOutput.match(/Loading pipeline components.*?(\d+)%/);
  if (pipelineMatch) {
    const componentProgress = Math.max(0, Math.min(100, Number(pipelineMatch[1]) || 0));
    setBackendLoadStage("Loading pipeline components...", 10 + Math.round(componentProgress * 0.25));
  }

  if (cleanOutput.includes("Loading Core ML models from")) {
    setBackendLoadStage("Loading Core ML model bundle...", 40);
  }
  if (cleanOutput.includes("Loading text_encoder")) {
    setBackendLoadStage("Loading text encoder...", 48);
  }
  if (cleanOutput.includes("Loading unet")) {
    setBackendLoadStage("Loading UNet neural engine model...", 62);
  }
  if (cleanOutput.includes("Loading vae_decoder")) {
    setBackendLoadStage("Loading VAE decoder...", 78);
  }
  if (cleanOutput.includes("Loading safety_checker")) {
    setBackendLoadStage("Loading safety checker...", 88);
  }
  if (cleanOutput.includes("Initializing Core ML pipe")) {
    setBackendLoadStage("Initializing Core ML pipeline...", 94);
  }
  if (cleanOutput.includes("Stable Diffusion configured")) {
    setBackendLoadStage("Configuring image resolution...", 97);
  }
  if (cleanOutput.includes("Core ML models loaded successfully")) {
    setBackendLoadStage("Core ML models loaded successfully.", 99);
  }
}

let lastCpuSample = null;
let cachedGpuInfo = null;
let cachedBackendOptions = null;
let cachedVramInfo = null;

// Detect physical CPU cores (not logical/hyperthreaded cores)
// llama.cpp docs: "Do NOT set threads too high — major cause of oversaturation"
function getPhysicalCores() {
  const cpus = os.cpus();
  const logicalCores = cpus.length;
  
  if (logicalCores <= 1) return 1;
  
  // Check if hyperthreading is likely: compare unique core IDs vs total
  // On Windows/Linux, os.cpus() lists each logical core separately
  // Physical cores typically have the same model but different speeds can indicate HT
  const uniqueModels = new Set(cpus.map(c => c.model)).size;
  
  // If we have very few unique models relative to core count, likely HT
  // Also check: if logical cores is exactly 2x a common physical core count
  const commonPhysicalCounts = [2, 4, 6, 8, 10, 12, 16, 20, 24, 32];
  const isLikelyHT = commonPhysicalCounts.some(physical => logicalCores === physical * 2);
  
  if (isLikelyHT || uniqueModels < logicalCores / 2) {
    return Math.max(1, Math.floor(logicalCores / 2));
  }
  
  return logicalCores;
}

// Get optimal thread count for llama.cpp
// GPU mode: fewer threads to avoid CPU-GPU contention (physical/2)
// CPU mode: use physical cores directly
function getOptimalThreads(isGpuMode) {
  const physicalCores = getPhysicalCores();
  if (isGpuMode) {
    // llama.cpp benchmark: 4 threads on 7-core CPU + GPU = 9.1 t/s (optimal)
    // vs 7 threads = 8.7 t/s (oversaturated)
    return Math.max(1, Math.floor(physicalCores / 2));
  }
  return Math.max(1, physicalCores);
}

function getCpuSample() {
  return os.cpus().reduce((acc, cpu) => {
    const times = cpu.times;
    acc.idle += times.idle;
    acc.total += times.user + times.nice + times.sys + times.idle + times.irq;
    return acc;
  }, { idle: 0, total: 0 });
}

function getCpuUsagePercent() {
  const current = getCpuSample();
  if (!lastCpuSample) {
    lastCpuSample = current;
    return 0;
  }

  const idleDelta = current.idle - lastCpuSample.idle;
  const totalDelta = current.total - lastCpuSample.total;
  lastCpuSample = current;

  if (totalDelta <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 1000) / 10));
}

function hasVulkanRuntime() {
  if (osPlatform !== "win32") return true;
  try {
    const sysPaths = [
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "vulkan-1.dll"),
      path.join(process.env.SystemRoot || "C:\\Windows", "SysWOW64", "vulkan-1.dll"),
    ];
    for (const dllPath of sysPaths) {
      if (fs.existsSync(dllPath)) return true;
    }
    try {
      execSync("where vulkan-1.dll", { stdio: "ignore" });
      return true;
    } catch (_) {}
  } catch (_) {}
  return false;
}

function detectLinuxGpuFromSysfs() {
  try {
    const pciDir = "/sys/bus/pci/devices";
    if (!fs.existsSync(pciDir)) return null;
    const entries = fs.readdirSync(pciDir);
    for (const entry of entries) {
      const vendorFile = path.join(pciDir, entry, "vendor");
      const deviceFile = path.join(pciDir, entry, "device");
      if (!fs.existsSync(vendorFile)) continue;
      const vendor = fs.readFileSync(vendorFile, "utf8").trim();
      let device = "";
      try { device = fs.readFileSync(deviceFile, "utf8").trim(); } catch (_) {}
      if (vendor === "0x10de") {
        return { name: `NVIDIA GPU (${device || entry})` };
      }
      if (vendor === "0x1002") {
        return { name: `AMD GPU (${device || entry})` };
      }
      if (vendor === "0x8086") {
        return { name: `Intel GPU (${device || entry})` };
      }
    }
  } catch (_) {}
  return null;
}

function isVirtualOrSoftwareGpu(name) {
  const lowercase = String(name || "").toLowerCase();
  return lowercase.includes("virtual desktop") ||
         lowercase.includes("remote display") ||
         lowercase.includes("microsoft basic render") ||
         lowercase.includes("citrix") ||
         lowercase.includes("software rasterizer") ||
         lowercase.includes("virtualbox") ||
         lowercase.includes("vmware");
}

let cachedPreferredVulkanBackend = null;
let cachedPreferredVulkanBackendChecked = false;
function getPreferredVulkanBackendName() {
  const explicit = String(process.env.SD_VULKAN_DEVICE || process.env.UAIS_VULKAN_DEVICE || "").trim();
  if (/^vulkan\d+$/i.test(explicit)) return explicit.toLowerCase();
  if (/^\d+$/.test(explicit)) return `vulkan${explicit}`;

  if (cachedPreferredVulkanBackendChecked) return cachedPreferredVulkanBackend || "vulkan0";
  cachedPreferredVulkanBackendChecked = true;
  cachedPreferredVulkanBackend = "vulkan0";

  if (osPlatform !== "linux") return cachedPreferredVulkanBackend;
  try {
    const result = spawnSync("vulkaninfo", ["--summary"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    const output = `${result.stdout || ""}\n${result.stderr || ""}`;
    const devices = [];
    let current = null;
    for (const line of output.split(/\r?\n/)) {
      const gpuMatch = line.match(/^\s*GPU(\d+)\s*:/i);
      if (gpuMatch) {
        current = { index: Number(gpuMatch[1]), name: "", type: "" };
        devices.push(current);
        continue;
      }
      if (!current) continue;
      const nameMatch = line.match(/deviceName\s*=\s*(.+)$/i);
      if (nameMatch) current.name = nameMatch[1].trim();
      const typeMatch = line.match(/deviceType\s*=\s*(.+)$/i);
      if (typeMatch) current.type = typeMatch[1].trim();
    }
    const usable = devices.filter((device) => Number.isInteger(device.index) && !isVirtualOrSoftwareGpu(device.name));
    const discrete = usable.find((device) => /discrete/i.test(device.type));
    const amd = usable.find((device) => /amd|radeon/i.test(device.name));
    const selected = discrete || amd || usable[0];
    if (selected) cachedPreferredVulkanBackend = `vulkan${selected.index}`;
  } catch (_) {}

  return cachedPreferredVulkanBackend;
}

let cachedLlamaCudaGpu = null;
let cachedLlamaCudaGpuChecked = false;
function detectLlamaCudaGpu() {
  if (cachedLlamaCudaGpuChecked) return cachedLlamaCudaGpu;
  cachedLlamaCudaGpuChecked = true;

  const backendPath = osPlatform === "win32"
    ? LLM_BACKEND_PATHS.winCuda
    : osPlatform === "linux"
      ? LLM_BACKEND_PATHS.linuxCuda
      : "";
  if (!backendPath || !fs.existsSync(backendPath)) return null;

  try {
    const result = spawnSync(backendPath, ["--list-devices"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    const output = `${result.stdout || ""}\n${result.stderr || ""}`;
    const devices = [];
    const devicePattern = /CUDA\d+\s*:\s*(.+?)\s+\(([\d.]+)\s+MiB(?:,\s*([\d.]+)\s+MiB free)?\)/gi;
    let match;
    while ((match = devicePattern.exec(output)) !== null) {
      devices.push({
        name: match[1].trim(),
        vram_gb: Math.round((Number(match[2]) / 1024) * 100) / 100,
        free_vram_gb: match[3] ? Math.round((Number(match[3]) / 1024) * 100) / 100 : null,
      });
    }
    let activeDevices = devices.filter(d => !isVirtualOrSoftwareGpu(d.name));
    if (activeDevices.length === 0) {
      activeDevices = devices;
    }
    cachedLlamaCudaGpu = activeDevices.sort((a, b) => b.vram_gb - a.vram_gb)[0] || null;
  } catch (_) {
    cachedLlamaCudaGpu = null;
  }
  return cachedLlamaCudaGpu;
}

let cachedLlamaVulkanGpu = null;
let cachedLlamaVulkanGpuChecked = false;
function detectLlamaVulkanGpu() {
  if (cachedLlamaVulkanGpuChecked) return cachedLlamaVulkanGpu;
  cachedLlamaVulkanGpuChecked = true;

  const backendPath = osPlatform === "win32"
    ? LLM_BACKEND_PATHS.winVulkan
    : osPlatform === "linux"
      ? LLM_BACKEND_PATHS.linuxVulkan
      : "";
  if (!backendPath || !fs.existsSync(backendPath)) return null;

  try {
    const result = spawnSync(backendPath, ["--list-devices"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    const output = `${result.stdout || ""}\n${result.stderr || ""}`;
    const devices = [];
    const devicePattern = /Vulkan\d+\s*:\s*(.+?)\s+\(([\d.]+)\s+MiB(?:,\s*([\d.]+)\s+MiB free)?\)/gi;
    let match;
    while ((match = devicePattern.exec(output)) !== null) {
      devices.push({
        name: match[1].trim(),
        vram_gb: Math.round((Number(match[2]) / 1024) * 100) / 100,
        free_vram_gb: match[3] ? Math.round((Number(match[3]) / 1024) * 100) / 100 : null,
      });
    }
    let activeDevices = devices.filter(d => !isVirtualOrSoftwareGpu(d.name));
    if (activeDevices.length === 0) {
      activeDevices = devices;
    }
    cachedLlamaVulkanGpu = activeDevices.sort((a, b) => b.vram_gb - a.vram_gb)[0] || null;
  } catch (_) {
    cachedLlamaVulkanGpu = null;
  }
  return cachedLlamaVulkanGpu;
}

let cachedLlamaSyclGpu = null;
let cachedLlamaSyclGpuChecked = false;
function detectLlamaSyclGpu() {
  if (cachedLlamaSyclGpuChecked) return cachedLlamaSyclGpu;
  cachedLlamaSyclGpuChecked = true;

  const backendPath = osPlatform === "win32"
    ? LLM_BACKEND_PATHS.winSycl
    : osPlatform === "linux"
      ? LLM_BACKEND_PATHS.linuxSycl
      : "";
  if (!backendPath || !fs.existsSync(backendPath)) return null;

  try {
    const result = spawnSync(backendPath, ["--list-devices"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    const output = `${result.stdout || ""}\n${result.stderr || ""}`;
    const devices = [];
    const devicePattern = /SYCL\d+\s*:\s*(.+?)\s+\(([\d.]+)\s+MiB(?:,\s*([\d.]+)\s+MiB free)?\)/gi;
    let match;
    while ((match = devicePattern.exec(output)) !== null) {
      devices.push({
        name: match[1].trim(),
        vram_gb: Math.round((Number(match[2]) / 1024) * 100) / 100,
        free_vram_gb: match[3] ? Math.round((Number(match[3]) / 1024) * 100) / 100 : null,
      });
    }
    cachedLlamaSyclGpu = devices.sort((a, b) => b.vram_gb - a.vram_gb)[0] || null;
  } catch (_) {
    cachedLlamaSyclGpu = null;
  }
  return cachedLlamaSyclGpu;
}

function getGpuInfo() {
  if (cachedGpuInfo) return cachedGpuInfo;

  if (osPlatform === "win32" || osPlatform === "linux") {
    const llamaCudaGpu = detectLlamaCudaGpu();
    if (llamaCudaGpu) {
      cachedGpuInfo = llamaCudaGpu;
      return cachedGpuInfo;
    }

    const llamaVulkanGpu = detectLlamaVulkanGpu();
    if (llamaVulkanGpu) {
      cachedGpuInfo = llamaVulkanGpu;
      return cachedGpuInfo;
    }

    try {
      const stdout = execSync(
        'powershell -NoProfile -Command "Get-CimInstance Win32_VideoController | ForEach-Object { [PSCustomObject]@{ Name = $_.Name; VRAM = [math]::Round($_.AdapterRAM / 1GB, 2) } } | ConvertTo-Json"',
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      if (stdout) {
        let gpus = [];
        try {
          const parsed = JSON.parse(stdout);
          if (Array.isArray(parsed)) {
            gpus = parsed;
          } else if (parsed && typeof parsed === "object") {
            gpus = [parsed];
          }
        } catch (_) {}

        if (gpus.length > 0) {
          const discreteKeywords = ["nvidia", "amd", "arc", "geforce", "radeon", "rtx", "gtx"];
          let activeGpus = gpus.filter(gpu => !isVirtualOrSoftwareGpu(gpu.Name));
          if (activeGpus.length === 0) {
            activeGpus = gpus;
          }
          let selectedGpu = activeGpus.find(gpu => {
            const name = String(gpu.Name || "").toLowerCase();
            return discreteKeywords.some(kw => name.includes(kw));
          });
          if (!selectedGpu) {
            selectedGpu = activeGpus[0];
          }
          cachedGpuInfo = {
            name: selectedGpu.Name || "Unknown GPU",
            vram_gb: typeof selectedGpu.VRAM === "number" ? selectedGpu.VRAM : 0
          };
          return cachedGpuInfo;
        }
      }
    } catch (_) {}
    // Fallback if Powershell fails or returns empty
    try {
      const output = execSync(
        "powershell -NoProfile -Command \"Get-CimInstance Win32_VideoController | Select-Object -First 1 -ExpandProperty Name\"",
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      if (output) {
        cachedGpuInfo = { name: output, vram_gb: 0 };
        return cachedGpuInfo;
      }
    } catch (_) {}
  }

  if (osPlatform === "darwin") {
    try {
      const output = execSync("system_profiler SPDisplaysDataType", {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const lines = output.split("\n");
      let currentGpu = null;
      const gpus = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("Chipset Model:")) {
          if (currentGpu) {
            gpus.push(currentGpu);
          }
          currentGpu = {
            name: trimmed.substring("Chipset Model:".length).trim(),
            vram_gb: 0,
          };
        } else if (currentGpu && (trimmed.startsWith("VRAM (Total):") || trimmed.startsWith("VRAM (Dynamic, Max):"))) {
          const valStr = trimmed.split(":")[1].trim(); // e.g. "2 GB" or "1536 MB"
          let bytesVal = 0;
          const numMatch = valStr.match(/^([\d\.]+)\s*(GB|MB)/i);
          if (numMatch) {
            const val = parseFloat(numMatch[1]);
            const unit = numMatch[2].toUpperCase();
            if (unit === "GB") {
              bytesVal = val;
            } else if (unit === "MB") {
              bytesVal = val / 1024;
            }
          }
          currentGpu.vram_gb = Math.round(bytesVal * 100) / 100;
        }
      }
      if (currentGpu) {
        gpus.push(currentGpu);
      }

      if (gpus.length > 0) {
        const isAppleSilicon = gpus.some(g => {
          const name = g.name.toLowerCase();
          return name.includes("apple") || name.includes("m1") || name.includes("m2") || name.includes("m3") || name.includes("m4");
        }) || (os.arch() === "arm64");

        if (isAppleSilicon) {
          const totalRamGb = Math.round((os.totalmem() / (1024 ** 3)) * 100) / 100;
          let selected = gpus.find(g => g.name.toLowerCase().includes("apple")) || gpus[0];
          cachedGpuInfo = {
            name: selected.name,
            vram_gb: totalRamGb
          };
          return cachedGpuInfo;
        } else {
          const discreteKeywords = ["nvidia", "amd", "radeon", "geforce"];
          let selected = gpus.find(gpu => {
            const name = gpu.name.toLowerCase();
            return discreteKeywords.some(kw => name.includes(kw));
          });
          if (!selected) {
            selected = gpus[0];
          }
          cachedGpuInfo = {
            name: selected.name,
            vram_gb: selected.vram_gb
          };
          return cachedGpuInfo;
        }
      }
    } catch (_) {}
    // Fallback if system_profiler command fails
    const totalRamGb = Math.round((os.totalmem() / (1024 ** 3)) * 100) / 100;
    cachedGpuInfo = { name: "Apple Metal GPU", vram_gb: totalRamGb };
    return cachedGpuInfo;
  }

  if (osPlatform === "linux") {
    // AMD cards: Scan /sys/class/drm/card*/device/vendor and mem_info_vram_total
    try {
      if (fs.existsSync("/sys/class/drm")) {
        const cards = fs.readdirSync("/sys/class/drm").filter(name => name.startsWith("card"));
        for (const card of cards) {
          const vendorPath = `/sys/class/drm/${card}/device/vendor`;
          const vramPath = `/sys/class/drm/${card}/device/mem_info_vram_total`;
          if (fs.existsSync(vendorPath) && fs.existsSync(vramPath)) {
            const vendor = fs.readFileSync(vendorPath, "utf8").trim();
            if (vendor === "0x1002") {
              const vramBytesStr = fs.readFileSync(vramPath, "utf8").trim();
              const vramBytes = parseFloat(vramBytesStr);
              if (!isNaN(vramBytes)) {
                cachedGpuInfo = {
                  name: "AMD Radeon GPU",
                  vram_gb: bytesToGib(vramBytes)
                };
                return cachedGpuInfo;
              }
            }
          }
        }
      }
    } catch (_) {}

    // NVIDIA cards: read /proc/driver/nvidia/gpus/*/information or run nvidia-smi
    try {
      if (fs.existsSync("/proc/driver/nvidia/gpus")) {
        const gpuDirs = fs.readdirSync("/proc/driver/nvidia/gpus");
        for (const gpuDir of gpuDirs) {
          const infoPath = `/proc/driver/nvidia/gpus/${gpuDir}/information`;
          if (fs.existsSync(infoPath)) {
            const info = fs.readFileSync(infoPath, "utf8");
            const modelMatch = info.match(/Model:\s+(.*)/);
            if (modelMatch) {
              const modelName = modelMatch[1].trim();
              let vram_gb = 0;
              try {
                const smiOut = execSync("nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits", {
                  encoding: "utf8",
                  stdio: ["ignore", "pipe", "ignore"]
                }).trim();
                const parsedVal = parseFloat(smiOut);
                if (!isNaN(parsedVal)) {
                  vram_gb = Math.round((parsedVal / 1024) * 100) / 100;
                }
              } catch (_) {}
              cachedGpuInfo = {
                name: modelName,
                vram_gb: vram_gb || 8.0
              };
              return cachedGpuInfo;
            }
          }
        }
      }
    } catch (_) {}

    try {
      const smiOut = execSync("nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits", {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      if (smiOut) {
        const lines = smiOut.split("\n");
        if (lines[0]) {
          const [name, totalMb] = lines[0].split(",").map(p => p.trim());
          const parsedVal = parseFloat(totalMb);
          cachedGpuInfo = {
            name: name || "NVIDIA GPU",
            vram_gb: !isNaN(parsedVal) ? Math.round((parsedVal / 1024) * 100) / 100 : 8.0
          };
          return cachedGpuInfo;
        }
      }
    } catch (_) {}

    const linuxGpu = detectLinuxGpuFromSysfs();
    if (linuxGpu) {
      cachedGpuInfo = {
        name: linuxGpu.name,
        vram_gb: 0
      };
      return cachedGpuInfo;
    }
  }

  cachedGpuInfo = { name: "Unavailable", vram_gb: 0 };
  return cachedGpuInfo;
}

// ── NPU Detection ─────────────────────────────────────────────────────────────
let cachedNpuInfo = null;
let cachedHasNpuHardware = null;

function hasNpuHardware() {
  if (cachedHasNpuHardware !== null) return cachedHasNpuHardware;

  if (osPlatform !== "win32" && osPlatform !== "linux") {
    cachedHasNpuHardware = false;
    return cachedHasNpuHardware;
  }

  try {
    if (osPlatform === "win32") {
      const deviceResult = spawnSync("wmic", [
        "path", "win32_pnpentity", "where", "Name like '%NPU%' or Name like '%Intel%AI%' or Name like '%VPU%'", "get", "Name", "/value"
      ], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
      if (deviceResult.status === 0 && deviceResult.stdout && /NPU|AI Boost|VPU/i.test(deviceResult.stdout)) {
        cachedHasNpuHardware = true;
        return cachedHasNpuHardware;
      }

      const cpuResult = spawnSync("wmic", ["cpu", "get", "Name", "/value"], {
        encoding: "utf8",
        timeout: 10000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (cpuResult.status === 0 && cpuResult.stdout) {
        const cpuName = cpuResult.stdout.toLowerCase();
        if (cpuName.includes("ultra") && (cpuName.match(/ultra\s*\d/) || cpuName.includes("core(tm) ultra"))) {
          cachedHasNpuHardware = true;
          return cachedHasNpuHardware;
        }
      }
    } else if (osPlatform === "linux") {
      const lspciResult = spawnSync("lspci", [], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
      if (lspciResult.status === 0 && lspciResult.stdout && lspciResult.stdout.toLowerCase().includes("npu")) {
        cachedHasNpuHardware = true;
        return cachedHasNpuHardware;
      }

      try {
        const sysPci = fs.readdirSync("/sys/bus/pci/devices");
        for (const dev of sysPci) {
          const vendorPath = `/sys/bus/pci/devices/${dev}/vendor`;
          const classPath = `/sys/bus/pci/devices/${dev}/class`;
          if (!fs.existsSync(vendorPath) || !fs.existsSync(classPath)) continue;
          const vendor = fs.readFileSync(vendorPath, "utf8").trim();
          const devClass = fs.readFileSync(classPath, "utf8").trim();
          if (vendor === "0x8086" && (devClass.includes("1180") || devClass.includes("acce"))) {
            cachedHasNpuHardware = true;
            return cachedHasNpuHardware;
          }
        }
      } catch (_) {}

      try {
        const cpuInfo = fs.readFileSync("/proc/cpuinfo", "utf8").toLowerCase();
        if (cpuInfo.includes("ultra") && cpuInfo.includes("intel")) {
          cachedHasNpuHardware = true;
          return cachedHasNpuHardware;
        }
      } catch (_) {}
    }
  } catch (_) {}

  cachedHasNpuHardware = false;
  return cachedHasNpuHardware;
}

function detectNpu() {
  if (cachedNpuInfo !== null) return cachedNpuInfo;
  cachedNpuInfo = { detected: false, vendor: null, name: null };
  
  if (osPlatform === "win32") {
    try {
      const output = execSync(
        'powershell -NoProfile -Command "Get-PnpDevice | Where-Object { $_.FriendlyName -match \'Intel.*NPU\' -or $_.FriendlyName -match \'Neural\' } | Select-Object -First 1 FriendlyName"',
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }
      ).trim();
      if (output && output.includes("NPU")) {
        cachedNpuInfo = { detected: true, vendor: "intel", name: output.trim() };
      }
    } catch (_) {}
  } else if (osPlatform === "linux") {
    try {
      const output = execSync("lspci | grep -i 'neural\|npu' || true", {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000
      }).trim();
      if (output) {
        const isIntel = output.toLowerCase().includes("intel");
        cachedNpuInfo = { 
          detected: true, 
          vendor: isIntel ? "intel" : "unknown", 
          name: output.split("\n")[0].trim() 
        };
      }
    } catch (_) {}
  }
  // macOS: Apple Silicon Neural Engine is part of the SoC, not a separate NPU device
  return cachedNpuInfo;
}

// ── GPU Layer Auto-Tuning ─────────────────────────────────────────────────────
// Calculate optimal GPU layer count from free VRAM to prevent OOM
function chooseAutoLayers(modelFilename, freeVramBytes, cacheTypeK = "q8_0", cacheTypeV = "q8_0") {
  let modelSizeGb = 4;
  let layerCount = 32;
  
  try {
    const modelPath = path.join(LLM_MODELS, modelFilename);
    if (fs.existsSync(modelPath)) {
      const stats = fs.statSync(modelPath);
      modelSizeGb = stats.size / (1024 * 1024 * 1024);
    }
  } catch (_) {}
  
  // Estimate layer count from model size (rough heuristic based on common architectures)
  if (modelSizeGb < 2) layerCount = 24;      // Small models (1-2B)
  else if (modelSizeGb < 4) layerCount = 32;   // Medium (3-4B)
  else if (modelSizeGb < 8) layerCount = 40;   // Large (7-8B)
  else if (modelSizeGb < 20) layerCount = 80;    // Very large (13-20B)
  else if (modelSizeGb < 40) layerCount = 100;   // Huge (30-40B)
  else layerCount = 120;                        // Massive (70B+)
  
  // Calculate approximate layer size
  const layerSizeGb = modelSizeGb / layerCount;
  
  // Account for KV cache memory with quantization
  // q8_0 = 0.5x, q4_0 = 0.25x of f16
  const kvCacheMultiplier = (cacheTypeK === "q4_0" || cacheTypeV === "q4_0") ? 0.25 :
                            (cacheTypeK === "q8_0" || cacheTypeV === "q8_0") ? 0.5 : 1.0;
  
  // Leave 15% VRAM headroom for KV cache + overhead + OS
  const usableVram = freeVramBytes * 0.85;
  const maxLayers = Math.floor(usableVram / (layerSizeGb * 1024 * 1024 * 1024));
  
  // Cap at total layers, return -1 if fits fully
  if (maxLayers >= layerCount) return -1;  // All layers fit
  return Math.max(0, maxLayers);
}

function getGgufModelSizeGb(modelFilename) {
  try {
    const modelPath = path.join(LLM_MODELS, modelFilename);
    if (fs.existsSync(modelPath)) {
      return fs.statSync(modelPath).size / (1024 * 1024 * 1024);
    }
  } catch (_) {}
  return 4;
}

function getStableSyclGpuLayers(modelFilename, requestedLayers) {
  if (process.env.LOCALAI_LLM_ALLOW_FULL_SYCL === "1") return requestedLayers;
  if (requestedLayers !== -1) return requestedLayers;

  const syclGpu = detectLlamaSyclGpu();
  const vramGb = syclGpu?.free_vram_gb || syclGpu?.vram_gb || 0;
  const modelSizeGb = getGgufModelSizeGb(modelFilename);
  if (vramGb > 0 && vramGb <= 8.5 && modelSizeGb >= 2.5) {
    return 0;
  }
  if (vramGb > 0 && vramGb <= 12 && modelSizeGb >= 5) {
    return 0;
  }
  return requestedLayers;
}

let nvidiaSmiCmd = "nvidia-smi";
let hasNvidiaSmi = null;

if (osPlatform === "win32") {
  const commonPath = "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe";
  if (fs.existsSync(commonPath)) {
    nvidiaSmiCmd = `"${commonPath}"`;
  }
}

let isPollingVram = false;
let lastVramPollTime = 0;

function pollNvidiaVram(force = false) {
  if (isPollingVram) return;
  if (hasNvidiaSmi === false) return;

  const now = Date.now();
  // If not forced, skip if nobody is watching, if the backend is running (driver
  // queries conflict & cause display lag), or if it has been polled too recently
  if (!force) {
    if (!telemetryDemand.allow("nvidia-smi")) {
      return;
    }
    if (backendProc !== null) {
      return;
    }
    if (now - lastVramPollTime < 4500) {
      return;
    }
  } else {
    telemetryDemand.noteForced();
  }

  isPollingVram = true;
  lastVramPollTime = now;
  const cmd = `${nvidiaSmiCmd} --query-gpu=name,memory.used,memory.total --format=csv,noheader,nounits`;
  exec(
    cmd,
    { stdio: ["ignore", "pipe", "ignore"] },
    (error, stdout) => {
      isPollingVram = false;
      if (error) {
        // Only permanently disable if we are not currently running a backend workload
        if (backendProc === null) {
          hasNvidiaSmi = false;
        }
        cachedVramInfo = null;
        return;
      }
      hasNvidiaSmi = true;
      const output = (stdout || "").trim();
      const firstLine = output.split(/\r?\n/)[0];
      if (!firstLine) {
        cachedVramInfo = null;
        return;
      }

      const [name, usedMb, totalMb] = firstLine.split(",").map(part => part.trim());
      cachedVramInfo = {
        gpu_name: name || getGpuInfo().name,
        vram_used_gb: Math.round((parseFloat(usedMb) / 1024) * 100) / 100,
        vram_total_gb: Math.round((parseFloat(totalMb) / 1024) * 100) / 100,
      };
    }
  );
}

// Start background VRAM polling (runs every 5 seconds, only active when backend is idle)
setInterval(() => pollNvidiaVram(false), 5000);
pollNvidiaVram(true);

function getNvidiaVram() {
  return cachedVramInfo;
}

let cachedLlamaVramInfo = null;
let isPollingLlamaVram = false;
let lastLlamaVramPollTime = 0;

function parseLlamaDeviceMemory(output) {
  const devices = [];
  const devicePattern = /(CUDA|Vulkan|SYCL)\d+\s*:\s*(.+?)\s+\(([\d.]+)\s+MiB(?:,\s*([\d.]+)\s+MiB free)?\)/gi;
  let match;
  while ((match = devicePattern.exec(output || "")) !== null) {
    const totalMiB = Number(match[3]);
    const freeMiB = match[4] ? Number(match[4]) : NaN;
    if (!Number.isFinite(totalMiB) || totalMiB <= 0) continue;

    const usedMiB = Number.isFinite(freeMiB) ? Math.max(0, totalMiB - freeMiB) : 0;
    devices.push({
      gpu_name: match[2].trim(),
      vram_used_gb: Math.round((usedMiB / 1024) * 100) / 100,
      vram_total_gb: Math.round((totalMiB / 1024) * 100) / 100,
    });
  }
  return devices.sort((a, b) => b.vram_total_gb - a.vram_total_gb)[0] || null;
}

function getLlamaTelemetryBackendPath() {
  // No darwin branch on purpose: a spawned `--list-devices` process reports the
  // Metal working set as its total and *its own* allocations as free, so it
  // would read ~0 used no matter what the running backend holds. macOS is
  // served by pollMetalVram() below, which measures the backends themselves.
  if (osPlatform === "win32") {
    if (fs.existsSync(LLM_BACKEND_PATHS.winVulkan)) return LLM_BACKEND_PATHS.winVulkan;
    if (fs.existsSync(LLM_BACKEND_PATHS.winSycl)) return LLM_BACKEND_PATHS.winSycl;
    if (fs.existsSync(LLM_BACKEND_PATHS.winHip)) return LLM_BACKEND_PATHS.winHip;
    if (fs.existsSync(LLM_BACKEND_PATHS.winCuda)) return LLM_BACKEND_PATHS.winCuda;
  } else if (osPlatform === "linux") {
    if (fs.existsSync(LLM_BACKEND_PATHS.linuxVulkan)) return LLM_BACKEND_PATHS.linuxVulkan;
    if (fs.existsSync(LLM_BACKEND_PATHS.linuxSycl)) return LLM_BACKEND_PATHS.linuxSycl;
    if (fs.existsSync(LLM_BACKEND_PATHS.linuxRocm)) return LLM_BACKEND_PATHS.linuxRocm;
    if (fs.existsSync(LLM_BACKEND_PATHS.linuxCuda)) return LLM_BACKEND_PATHS.linuxCuda;
  }
  return null;
}

function pollLlamaVram(force = false) {
  if (isPollingLlamaVram) return;

  const now = Date.now();
  // The costly one: a whole backend binary is started, initialises
  // Vulkan/CUDA/SYCL, prints two numbers and exits — every five seconds, whether
  // or not anybody is looking at the monitor. Skipped while nobody is.
  if (!force) {
    if (!telemetryDemand.allow("llama.cpp --list-devices")) {
      return;
    }
    if (now - lastLlamaVramPollTime < 4500) {
      return;
    }
  } else {
    telemetryDemand.noteForced();
  }

  const backendPath = getLlamaTelemetryBackendPath();
  if (!backendPath) return;

  isPollingLlamaVram = true;
  lastLlamaVramPollTime = now;
  execFile(
    backendPath,
    ["--list-devices"],
    { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 },
    (error, stdout, stderr) => {
      isPollingLlamaVram = false;
      if (error) {
        cachedLlamaVramInfo = null;
        return;
      }
      cachedLlamaVramInfo = parseLlamaDeviceMemory(`${stdout || ""}\n${stderr || ""}`);
    }
  );
}

setInterval(() => pollLlamaVram(false), 5000);
pollLlamaVram(true);

function getLlamaVram() {
  return cachedLlamaVramInfo;
}

// ── Apple Silicon: the VRAM chip's only real source ──────────────────────────
//
// Neither poll above can read a Mac (no nvidia-smi, and Metal answers a
// `--list-devices` process with that process's own ~0 allocations), so before
// this the chip showed `0.0 / <total RAM> GB` forever. gpu-memory-telemetry.cjs
// has the full account; in short, used is the resident set of the backends that
// actually hold weights, and total is the learned Metal working set.
let cachedMetalVramInfo = null;
let isPollingMetalVram = false;
let lastMetalVramPollTime = 0;

/** Every live child that can hold model weights in the shared pool. */
function gpuBackendPids() {
  const pids = [];
  const push = (proc) => {
    const pid = Number(proc && proc.pid);
    if (Number.isFinite(pid) && pid > 0) pids.push(pid);
  };
  push(llmProc);
  push(backendProc);
  push(openvinoProc);
  if (textModelPoolInstance) {
    for (const instance of textModelPoolInstance.instances.values()) {
      push(instance && instance.child);
    }
  }
  return Array.from(new Set(pids));
}

function metalVramSummary(residentBytes) {
  const gpuConfig = readModelMemoryBudget().gpu || {};
  let gpuName = "";
  try {
    gpuName = getGpuInfo().name || "";
  } catch (_) {}
  return gpuMemorySummary({
    platform: osPlatform,
    gpuName,
    totalRamBytes: os.totalmem(),
    workingSetGb: memoryCalibration.workingSetGb(),
    ratio: Number(gpuConfig.unifiedWorkingSetRatio ?? DEFAULT_UNIFIED_WORKING_SET_RATIO),
    residentBytes,
  });
}

function pollMetalVram(force = false) {
  if (osPlatform !== "darwin") return;
  if (isPollingMetalVram) return;

  const now = Date.now();
  if (!force) {
    if (!telemetryDemand.allow("ps (unified memory)")) {
      return;
    }
    if (now - lastMetalVramPollTime < 4500) {
      return;
    }
  } else {
    telemetryDemand.noteForced();
  }
  lastMetalVramPollTime = now;

  const pids = gpuBackendPids();
  if (pids.length === 0) {
    // Nothing is loaded, so there is nothing to measure: report the ceiling and
    // an honest zero without spawning `ps` to learn it.
    cachedMetalVramInfo = metalVramSummary(0);
    return;
  }

  isPollingMetalVram = true;
  // One fixed argv for the whole listing: pids stay out of the command line and
  // one backend more or less (the arena pool loads and unloads) changes nothing.
  execFile(
    "ps",
    PS_ARGS,
    { windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
    (error, stdout) => {
      isPollingMetalVram = false;
      // Keep the previous reading rather than flashing a zero: a failed `ps`
      // says nothing about the model that is still resident.
      if (error) return;
      cachedMetalVramInfo = metalVramSummary(residentBytesFromPs(stdout, pids));
    }
  );
}

if (osPlatform === "darwin") {
  setInterval(() => pollMetalVram(false), 5000);
  pollMetalVram(true);
}

function getMetalVram() {
  return cachedMetalVramInfo;
}

// ── Resource governor ────────────────────────────────────────────────────────
//
// Gives a loaded engine back when the machine is genuinely short of memory, and
// only an engine that can come back by itself. resource-governor.cjs holds the
// rules, the per-tier thresholds and the wording of every reason; this is the
// wiring — what is loaded, when it was last used, and what the machine says
// about memory right now.
//
// It exists because nothing was ever released: a chat model stayed resident
// until the user unloaded it by hand, so a machine used for one question an hour
// ago was still holding its weights while macOS compressed other processes and
// started swapping.
const RESOURCE_GOVERNOR_STATE_PATH = process.env.LUKE_RESOURCE_GOVERNOR_FILE
  ? path.resolve(process.env.LUKE_RESOURCE_GOVERNOR_FILE)
  : path.join(ROOT, "app", "runtime-state", "resource-governor.json");

// When each engine was last asked for something. A release is only worth its
// reload if the engine has been sitting unused, so this is what "idle" means.
const engineLastUsedAt = { text: 0, arena: 0, image: 0, speech: 0, tts: 0 };
let llmRequestsInFlight = 0;
let cachedMachineTier = null;
let resourceGovernorStatus = {
  enabled: true,
  tier: null,
  lastSweepAt: null,
  pressure: null,
  decision: null,
  engines: [],
  lastRelease: null,
  // Why the last load was refused. A refusal used to reach the user as "not
  // enough memory" with no word about why nothing could be freed, which reads
  // as the app giving up rather than the governor explaining itself.
  lastRefusal: null,
};

let llmStartedAt = null;

// What the mmap preference actually became for the loaded model. The Settings
// screen shows the preference; this is the outcome, which the filesystem can
// override without the preference changing at all.
let lastMmapDecision = null;

function noteEngineUsed(engineId) {
  if (engineId in engineLastUsedAt) engineLastUsedAt[engineId] = Date.now();
}

function machineTier() {
  if (cachedMachineTier) return cachedMachineTier;
  try {
    cachedMachineTier = getHardwareSpecs().tier || "mid";
  } catch (_) {
    cachedMachineTier = "mid";
  }
  return cachedMachineTier;
}

function readResourceGovernorOverrides() {
  // Machine-local on purpose: the tracked config folder is a seed the app must
  // not write, and a file git tracks is a file that can block a pull.
  // The read is shared with the API route, so a key the governor does not
  // understand can never reach it from a hand-edited file either.
  return readGovernorOverrides(RESOURCE_GOVERNOR_STATE_PATH);
}

function resourceGovernorPolicy() {
  return policyFor({ tier: machineTier(), overrides: readResourceGovernorOverrides() });
}

function runQuietCommand(command, args) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(error ? "" : String(stdout || ""))
    );
  });
}

/**
 * The signals that mean "this machine is short". macOS answers with swap in use
 * and the memory compressor; Linux with MemAvailable and swap. Windows has no
 * cheap equivalent short of spawning PowerShell, and os.freemem() there is not a
 * distress signal, so the governor reports no signal and stays out of the way
 * rather than guess — a wrong guess takes a model away from somebody who was
 * about to use it.
 */
async function sampleMemorySignals() {
  const totalRamBytes = os.totalmem();

  if (osPlatform === "linux") {
    try {
      const parsed = parseMeminfo(fs.readFileSync("/proc/meminfo", "utf8"));
      return {
        totalRamBytes,
        availableBytes: parsed.availableBytes,
        swapUsedBytes: parsed.swapUsedBytes,
        compressorBytes: null,
      };
    } catch (_) {
      return { totalRamBytes, availableBytes: null, swapUsedBytes: null, compressorBytes: null };
    }
  }

  if (osPlatform === "darwin") {
    const [swapText, vmStatText] = await Promise.all([
      runQuietCommand("sysctl", ["-n", "vm.swapusage"]),
      runQuietCommand("vm_stat", []),
    ]);
    return {
      totalRamBytes,
      // free + inactive on macOS is file cache, not headroom, so it is not
      // offered as a signal: it would call a healthy machine tight all day.
      availableBytes: null,
      swapUsedBytes: parseSwapUsage(swapText),
      compressorBytes: parseCompressorBytes(vmStatText),
    };
  }

  return { totalRamBytes, availableBytes: null, swapUsedBytes: null, compressorBytes: null };
}

/**
 * Everything that currently holds memory, governed or not. The ungoverned ones
 * are listed with the reason they are left alone, so the status endpoint shows
 * what the governor saw and declined to touch instead of looking idle.
 */
// The Generator polls /api/generation-progress once a second for the whole of a
// generation, and generation itself runs browser-to-backend: that poll is the
// only window the server has into the work, so a poll inside this grace means an
// image may still be in flight and the engine must not be taken.
const IMAGE_POLL_GRACE_MS = 5000;

function governedEngines() {
  const poolInstances = textModelPoolInstance
    ? Array.from(textModelPoolInstance.instances.values())
    : [];
  const arenaBytes = poolInstances.reduce((sum, instance) => sum + (Number(instance.sizeBytes) || 0), 0);

  return [
    {
      id: "text",
      label: `Chat model ${modelName(llmSettings.model) || "(none)"}`,
      resident: Boolean((llmReady || llmProc) && llmSettings.model),
      restorable: ENGINE_RULES.text.restorable,
      makeRoom: ENGINE_RULES.text.makeRoom,
      // Never take a model away mid-answer, and never during an arena round,
      // which releases the chat model itself and restores it afterwards.
      busy: llmRequestsInFlight > 0 || activeArenaRuns.size > 0 || Boolean(releasedMainModel),
      sizeGb: bytesToGib(mainChatModelBytes()),
      lastUsedAt: engineLastUsedAt.text || null,
    },
    {
      id: "arena",
      label: `Arena pool (${poolInstances.length} model${poolInstances.length === 1 ? "" : "s"})`,
      resident: poolInstances.length > 0,
      restorable: ENGINE_RULES.arena.restorable,
      makeRoom: ENGINE_RULES.arena.makeRoom,
      busy: activeArenaRuns.size > 0,
      sizeGb: bytesToGib(arenaBytes),
      lastUsedAt: engineLastUsedAt.arena || null,
    },
    {
      id: "image",
      label: `Image model ${modelName(currentSettings.model) || "(none)"}`,
      // The OpenVINO worker is not started by its own generate route, so a
      // release there would make the user load the model again by hand: only the
      // SD backend, which the Generator restarts on demand, may be given up.
      resident: Boolean((backendReady || backendProc) && currentSettings.model) && !openvinoProc,
      restorable: ENGINE_RULES.image.restorable,
      makeRoom: ENGINE_RULES.image.makeRoom,
      notRestorableBecause: ENGINE_RULES.image.reason,
      // Generation runs browser-to-backend, so all the server can see is its own
      // consumers: a load in flight, a server-side generation, or Social Agency
      // with its scheduler armed for a calendar post.
      busy:
        Boolean(backendLoadState.active) ||
        Boolean(generationState.active) ||
        Date.now() - Number(engineLastUsedAt.image || 0) < IMAGE_POLL_GRACE_MS ||
        imageWantedByScheduler(),
      sizeGb: bytesToGib(Number(imageModelResidentBytes) || 0),
      lastUsedAt: engineLastUsedAt.image || null,
    },
    // Speech and TTS hold no process between requests — transcription spawns
    // whisper-cli, synthesis spawns the Kokoro worker, and each exits with its
    // result. Their flags are bookkeeping, so there is no memory here to give
    // back and no release that could ever help.
    {
      id: "speech",
      label: `Speech ${modelName(speechSettings.model) || "(none)"}`,
      resident: Boolean(speechReady && speechSettings.model),
      restorable: ENGINE_RULES.speech.restorable,
      notRestorableBecause: ENGINE_RULES.speech.reason,
      busy: false,
      sizeGb: 0,
      lastUsedAt: engineLastUsedAt.speech || null,
    },
    {
      id: "tts",
      label: `TTS ${modelName(ttsSettings.model) || "(none)"}`,
      resident: Boolean(ttsReady && ttsSettings.model),
      restorable: ENGINE_RULES.tts.restorable,
      notRestorableBecause: ENGINE_RULES.tts.reason,
      busy: false,
      sizeGb: 0,
      lastUsedAt: engineLastUsedAt.tts || null,
    },
  ];
}

async function releaseEngine(engineId, decision, { insideLlmLock = false } = {}) {
  if (engineId === "text") {
    // Snapshot first: this is what makes the release reversible, and the chat
    // route restores it before answering the next message.
    releasedMainModel = {
      model: modelName(llmSettings.model),
      contextSize: Number(llmSettings.contextSize) || 0,
      gpuLayers: Number.isFinite(Number(llmSettings.gpuLayers)) ? Number(llmSettings.gpuLayers) : -1,
      threads: Number(llmSettings.threads) || 0,
      releasedBy: "governor",
      reason: decision.reason,
      releasedAt: Date.now(),
    };
    // The sweep runs outside the LLM lock and must queue behind whatever the
    // model is doing. A load that is making room is already inside that lock,
    // and the lock is a promise queue: queueing there would wait for itself.
    if (insideLlmLock) await killLlm();
    else await runExclusiveLlmOperation(() => killLlm());
    return true;
  }

  if (engineId === "arena") {
    await unloadArenaPool();
    return true;
  }

  if (engineId === "image") {
    // Reversible from the browser: the Generator reads /api/backend-status
    // before generating and restarts a backend that is not running, and
    // killBackend() keeps the settings it restarts with. governedEngines()
    // checked first that no server-side consumer wants it.
    await killBackend();
    return true;
  }

  return false;
}

/**
 * Social Agency generates its own images through the backend, so a calendar post
 * is a consumer the governor must not starve. The scheduler itself is armed at
 * boot, so "the scheduler is running" says nothing: what matters is work already
 * in flight, or a post coming due inside the reserve below — a tick starts a
 * workflow at the post's own time, and stopping plus reloading the backend takes
 * longer than the 60 s tick. If the state cannot be read, assume something wants
 * the engine.
 */
const IMAGE_SCHEDULER_RESERVE_MS = 10 * 60000;
function imageWantedByScheduler() {
  if (!socialAgencyRuntime || typeof socialAgencyRuntime.getSchedulerStatus !== "function") return false;
  try {
    const status = socialAgencyRuntime.getSchedulerStatus();
    if (!status) return false;
    if (Number(status.activeCount) > 0) return true;
    const nextPostAt = Date.parse(status.nextPostAt || "");
    return Number.isFinite(nextPostAt) && nextPostAt - Date.now() <= IMAGE_SCHEDULER_RESERVE_MS;
  } catch (_) {
    return true;
  }
}

/**
 * Load-time make-room: both load paths refuse a model that cannot fit, and the
 * refusal tells the user to unload something by hand. Before refusing, ask
 * whether an engine that starts again on demand is holding exactly that room.
 * This is the only path allowed to give up the image engine, because generation
 * runs browser-to-backend and the server cannot tell how long it has been idle.
 */
async function makeRoomForLoad({ budget = null, wanted = "this model", insideLlmLock = false, keepIds = [] } = {}) {
  // Both figures are already GB, so this subtraction stays in GB: dividing
  // them by 1024³ again is what made every shortfall 0.00 GB.
  const shortfallGb = gbShortfall(budget?.estimateGb, budget?.availableGb);
  const plan = planMakeRoom({
    shortfallGb,
    engines: governedEngines(),
    policy: resourceGovernorPolicy(),
    // The engine this load replaces is released by the load itself. Putting it in
    // the plan killed the backend and then gave up, so a swap could never happen.
    keepIds,
  });

  if (plan.code !== "MAKE_ROOM") {
    // Only the interesting failure is worth a line: "nothing else is loaded" is
    // already what the blocking message says.
    if (plan.code === "CANNOT_MAKE_ROOM") console.log(`  [governor] ${plan.reason}`);
    return { released: [], code: plan.code, reason: plan.reason };
  }

  const released = [];
  for (const engine of plan.engines) {
    const done = await releaseEngine(
      engine.id,
      { code: "MEMORY_MAKE_ROOM", reason: plan.reason },
      { insideLlmLock }
    );
    if (done) released.push(engine.label || engine.id);
  }
  if (released.length === 0) return { released: [], code: plan.code, reason: plan.reason };

  console.log(
    `  [governor] released ${released.join(" + ")} (${plan.freedGb} GB) so ${wanted} can load; ` +
      `it starts again on demand`
  );
  resourceGovernorStatus.lastRelease = {
    engine: plan.engines.map((engine) => engine.id).join("+"),
    code: "MEMORY_MAKE_ROOM",
    sizeGb: plan.freedGb,
    at: Date.now(),
    for: wanted,
  };
  return { released, code: "MEMORY_MAKE_ROOM", reason: plan.reason };
}

async function sweepResourceGovernor() {
  try {
    const policy = resourceGovernorPolicy();
    if (policy.enabled === false) {
      resourceGovernorStatus = { ...resourceGovernorStatus, enabled: false, lastSweepAt: Date.now() };
      return;
    }

    const signals = await sampleMemorySignals();
    const pressure = assessMemoryPressure({ platform: osPlatform, policy, ...signals });
    const engines = governedEngines();
    const decision = planRelease({ now: Date.now(), engines, pressure, policy });

    resourceGovernorStatus = {
      enabled: true,
      tier: policy.tier,
      lastSweepAt: Date.now(),
      pressure,
      decision: {
        code: decision.code || null,
        engine: decision.engine ? decision.engine.id : null,
        reason: decision.reason,
      },
      engines: engines.map((engine) => ({
        id: engine.id,
        label: engine.label,
        resident: engine.resident,
        restorable: engine.restorable,
        makeRoom: Boolean(engine.makeRoom),
        busy: engine.busy,
        sizeGb: engine.sizeGb,
        idleMinutes: engine.lastUsedAt ? Math.round((Date.now() - engine.lastUsedAt) / 60000) : null,
        notRestorableBecause: engine.notRestorableBecause || null,
      })),
      lastRelease: resourceGovernorStatus.lastRelease,
    };

    if (!decision.engine) return;

    const released = await releaseEngine(decision.engine.id, decision);
    if (!released) return;
    console.log(`  [governor] ${decision.reason}`);
    resourceGovernorStatus.lastRelease = {
      engine: decision.engine.id,
      code: decision.code,
      sizeGb: decision.engine.sizeGb,
      at: Date.now(),
    };
  } catch (error) {
    // A governor that throws would be worse than no governor: it runs on a
    // timer, so one bad sweep must not become an unhandled rejection.
    console.warn(`  [governor] sweep failed: ${error?.message || error}`);
  }
}

// Not gated on telemetry demand: this protects the machine while it works, not
// while somebody watches it work. One sweep a minute, and a sweep costs two
// small commands on macOS and one file read on Linux.
const resourceGovernorSweepMs = Math.max(15000, Number(resourceGovernorPolicy().sweepMs) || 60000);
setInterval(() => {
  sweepResourceGovernor();
}, resourceGovernorSweepMs);

function readJsonFile(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_) {
    return fallback;
  }
}

function writeJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function getPersistedLlmModelSettings() {
  // This machine's copy wins. The seed is the fallback, so a checkout that has
  // been saving into it all along keeps the settings it already has - nothing
  // is lost by the move, it just stops being written from here on.
  if (fs.existsSync(LLM_MODEL_SETTINGS_STATE_PATH)) {
    return readJsonFile(LLM_MODEL_SETTINGS_STATE_PATH, { models: {} });
  }

  return readJsonFile(LLM_MODEL_SETTINGS_PATH, { models: {} });
}

function savePersistedLlmModelSettings(settings) {
  writeJsonFile(
    LLM_MODEL_SETTINGS_STATE_PATH,
    settings && typeof settings === "object" ? settings : { models: {} },
  );
}

function getLlmModelSettings(filename) {
  const safeFilename = path.basename(String(filename || ""));
  if (!safeFilename) return {};
  const settings = getPersistedLlmModelSettings();
  return settings.models?.[safeFilename] || {};
}

function updateLlmModelSettings(filename, patch) {
  const safeFilename = path.basename(String(filename || ""));
  if (!safeFilename) return {};
  const allSettings = getPersistedLlmModelSettings();
  if (!allSettings.models || typeof allSettings.models !== "object") allSettings.models = {};
  const previous = allSettings.models[safeFilename] || {};
  const next = {
    ...previous,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  allSettings.models[safeFilename] = next;
  // Remember the selection itself, so the next boot knows which model the
  // mmap preview is about before anybody presses Load.
  allSettings.lastModel = safeFilename;
  savePersistedLlmModelSettings(allSettings);
  return next;
}

function getPersistedLlmBenchmarks() {
  return readJsonFile(LLM_BENCHMARK_PATH, { results: [] });
}

function savePersistedLlmBenchmarks(benchmarks) {
  writeJsonFile(LLM_BENCHMARK_PATH, benchmarks && typeof benchmarks === "object" ? benchmarks : { results: [] });
}

function recordLlmBenchmark(result) {
  const benchmarks = getPersistedLlmBenchmarks();
  const results = Array.isArray(benchmarks.results) ? benchmarks.results : [];
  results.unshift({
    ...result,
    createdAt: new Date().toISOString(),
  });
  benchmarks.results = results.slice(0, 100);
  savePersistedLlmBenchmarks(benchmarks);
  return benchmarks.results[0];
}

function parseLlamaDeviceList(output) {
  const devices = [];
  const devicePattern = /(CUDA|Vulkan|SYCL|HIP|ROCm)\d*\s*:\s*(.+?)\s+\(([\d.]+)\s+MiB(?:,\s*([\d.]+)\s+MiB free)?\)/gi;
  let match;
  while ((match = devicePattern.exec(output || "")) !== null) {
    const totalMiB = Number(match[3]);
    const freeMiB = match[4] ? Number(match[4]) : NaN;
    if (!Number.isFinite(totalMiB) || totalMiB <= 0) continue;
    devices.push({
      type: match[1],
      name: match[2].trim(),
      vram_gb: Math.round((totalMiB / 1024) * 100) / 100,
      free_vram_gb: Number.isFinite(freeMiB) ? Math.round((freeMiB / 1024) * 100) / 100 : null,
    });
  }
  return devices.sort((a, b) => b.vram_gb - a.vram_gb);
}

let cachedMacRamUsedGb = null;
function pollMacRam() {
  if (osPlatform !== "darwin") return;
  exec("vm_stat", (err, stdout) => {
    if (err) return;
    try {
      const vmStat = stdout.toString();
      const pageSizeMatch = vmStat.match(/page size of (\d+) bytes/);
      const pageSize = pageSizeMatch ? parseInt(pageSizeMatch[1], 10) : 4096;

      const getVal = (key) => {
        const match = vmStat.match(new RegExp(key + ":\\s+(\\d+)\\."));
        return match ? parseInt(match[1], 10) : 0;
      };

      const freePages = getVal("Pages free");
      const inactivePages = getVal("Pages inactive");
      const speculativePages = getVal("Pages speculative");
      
      const totalFreeBytes = (freePages + inactivePages + speculativePages) * pageSize;
      cachedMacRamUsedGb = bytesToGib(os.totalmem() - totalFreeBytes);
    } catch (e) {
      // Ignore parsing errors
    }
  });
}

if (osPlatform === "darwin") {
  pollMacRam();
  // `vm_stat` is cheap, but it is still a spawned process every five seconds for
  // a number that only the monitor reads, so it pauses with the rest of them.
  setInterval(() => {
    if (telemetryDemand.allow("vm_stat")) pollMacRam();
  }, 5000);
}

function getHardwareSpecs() {
  const cpus = os.cpus();
  const gpu = getGpuInfo();
  const ramTotalGb = bytesToGib(os.totalmem());
  const gpuVramGb = gpu.vram_gb || 0;
  const physicalCores = getPhysicalCores();
  const logicalCores = cpus.length;
  const npuInfo = detectNpu();

  // Tiering logic
  let tier = "low";
  let tierReason = "";

  const isAppleSilicon = osPlatform === "darwin" && (os.arch() === "arm64" || String(cpus[0]?.model || "").toLowerCase().includes("apple"));

  if (isAppleSilicon) {
    if (ramTotalGb >= 16) {
      tier = "high";
      tierReason = `Apple Silicon Mac with ${ramTotalGb} GB unified memory.`;
    } else if (ramTotalGb >= 8) {
      tier = "mid";
      tierReason = `Apple Silicon Mac with ${ramTotalGb} GB unified memory.`;
    } else {
      tier = "low";
      tierReason = `Apple Silicon Mac with ${ramTotalGb} GB unified memory.`;
    }
  } else {
    if (gpuVramGb >= 12) {
      tier = "high";
      tierReason = `Discrete GPU with ${gpuVramGb} GB VRAM.`;
    } else if (gpuVramGb >= 6) {
      tier = "mid";
      tierReason = `GPU with ${gpuVramGb} GB VRAM.`;
    } else {
      tier = "low";
      tierReason = `GPU with ${gpuVramGb} GB VRAM and ${ramTotalGb} GB RAM.`;
    }
  }

  // Recommended text settings per tier
  const recommendedTextSettings = {
    low: {
      contextSize: 2048,
      threads: Math.max(1, physicalCores),
      gpuLayers: 0,
      cacheTypeK: "q4_0",
      cacheTypeV: "q4_0",
      flashAttn: true,
      mlock: true,
      mmap: true,
      cachePrompt: true,
      batchSize: 256,
      ubatchSize: 256,
      performanceProfile: "potato",
    },
    mid: {
      contextSize: 4096,
      threads: Math.max(1, Math.floor(physicalCores / 2)),
      gpuLayers: -1,
      cacheTypeK: "q8_0",
      cacheTypeV: "q8_0",
      flashAttn: true,
      mlock: false,
      mmap: true,
      cachePrompt: true,
      batchSize: 512,
      ubatchSize: 512,
      performanceProfile: "balanced",
    },
    high: {
      contextSize: 8192,
      threads: Math.max(1, Math.floor(physicalCores / 2)),
      gpuLayers: -1,
      cacheTypeK: "q8_0",
      cacheTypeV: "q8_0",
      flashAttn: true,
      mlock: false,
      mmap: true,
      cachePrompt: true,
      batchSize: 1024,
      ubatchSize: 1024,
      performanceProfile: "high",
    },
  };

  // Recommended models catalog matching contract exactly
  let recommended_models = [];
  if (tier === "high") {
    recommended_models = [
      {
        name: "Llama 3 8B Instruct (Q8_0)",
        filename: "Meta-Llama-3-8B-Instruct-Q8_0.gguf",
        approxSize: "8.5 GB",
        url: "https://huggingface.co/QuantFactory/Meta-Llama-3-8B-Instruct-GGUF/resolve/main/Meta-Llama-3-8B-Instruct-Q8_0.gguf",
        notes: "Near-lossless precision for high quality responses.",
        reason: tierReason
      },
      {
        name: "Mistral 7B Instruct v0.3 (Q8_0)",
        filename: "Mistral-7B-Instruct-v0.3.Q8_0.gguf",
        approxSize: "7.7 GB",
        url: "https://huggingface.co/TheBloke/Mistral-7B-Instruct-v0.3-GGUF/resolve/main/Mistral-7B-Instruct-v0.3.Q8_0.gguf",
        notes: "Superb instruction-following and context window size.",
        reason: tierReason
      }
    ];
  } else if (tier === "mid") {
    recommended_models = [
      {
        name: "Llama 3 8B Instruct (Q4_K_M)",
        filename: "Meta-Llama-3-8B-Instruct-Q4_K_M.gguf",
        approxSize: "4.8 GB",
        url: "https://huggingface.co/QuantFactory/Meta-Llama-3-8B-Instruct-GGUF/resolve/main/Meta-Llama-3-8B-Instruct-Q4_K_M.gguf",
        notes: "Great balance of speed and performance.",
        reason: tierReason
      },
      {
        name: "Phi-3 Mini Instruct (Q4_K_M)",
        filename: "Phi-3-mini-4k-instruct-q4.gguf",
        approxSize: "2.2 GB",
        url: "https://huggingface.co/microsoft/Phi-3-mini-4k-instruct-gguf/resolve/main/Phi-3-mini-4k-instruct-q4.gguf",
        notes: "Lightweight and fast, optimized by Microsoft.",
        reason: tierReason
      }
    ];
  } else {
    recommended_models = [
      {
        name: "Qwen 2.5 Coder 0.5B Instruct (Q4_K_M)",
        filename: "qwen2.5-coder-0.5b-instruct-q4_k_m.gguf",
        approxSize: "491 MB",
        url: "https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF/resolve/main/qwen2.5-coder-0.5b-instruct-q4_k_m.gguf",
        notes: "Extremely fast, lightweight assistant, perfect for low RAM/VRAM machines.",
        reason: tierReason
      },
      {
        name: "SmolLM2 1.7B Instruct (Q4_K_M)",
        filename: "smollm2-1.7b-instruct-q4_k_m.gguf",
        approxSize: "1.1 GB",
        url: "https://huggingface.co/HuggingFaceTB/SmolLM2-1.7B-Instruct-GGUF/resolve/main/smollm2-1.7b-instruct-q4_k_m.gguf",
        notes: "Excellent lightweight assistant with strong logic, reasoning, and prompt expansion capabilities.",
        reason: tierReason
      }
    ];
  }

  // What the image workspace should default to on this machine.
  //
  // `tier` has been computed here for a long time but only ever reached the text
  // side, so the image settings were the same numbers on a 4 GB laptop and a
  // 24 GB card — 1024² SDXL on the first is an out-of-memory error, 512² on the
  // second throws away detail the card has already paid for.
  //
  // The model is unknown here (the server does not know which checkpoint the
  // Generator has loaded when this is called), so the machine half is published
  // alone: the side, the hires budget and whether VAE tiling is needed. The
  // family half is filled in by the frontend, from the same module.
  const imageProfile = planImageQualityProfile({ tier, vramGb: gpuVramGb });

  return {
    os_name: `${os.type()} ${os.release()}`,
    cpu_name: cpus[0]?.model || "Unavailable",
    cpu_cores_physical: physicalCores,
    cpu_cores_logical: logicalCores,
    ram_total_gb: ramTotalGb,
    gpu_name: gpu.name,
    gpu_vram_gb: gpuVramGb,
    npu: npuInfo,
    tier,
    recommended_models,
    recommended_text_settings: recommendedTextSettings[tier] || recommendedTextSettings.mid,
    recommended_image_settings: {
      ...imageProfile,
      // A worked example at this tier, so a caller with no model name still gets
      // usable numbers rather than a shape it has to interpret.
      example: planImageQuality({ tier, vramGb: gpuVramGb, preset: "auto" }),
    },
  };
}

function getTelemetry() {
  const vram = getNvidiaVram();
  // Order of authority per platform: the driver's own numbers first
  // (nvidia-smi), then — on macOS only, where no such number exists — the
  // unified-memory reading, then llama.cpp's device list (CUDA/Vulkan/SYCL).
  const deviceVram = vram || (osPlatform === "darwin" ? getMetalVram() : null) || getLlamaVram();
  let ram_used_gb = bytesToGib(os.totalmem() - os.freemem());
  if (osPlatform === "darwin" && cachedMacRamUsedGb !== null) {
    ram_used_gb = cachedMacRamUsedGb;
  }
  const gpu = getGpuInfo();
  return {
    cpu_usage: getCpuUsagePercent(),
    // The RAM figure above is machine-wide, and on a desktop with a browser
    // open most of it is other people's work. The share this app is actually
    // responsible for — this server process — travels with it, so the chip can
    // show both instead of inviting the reader to blame the app for macOS.
    server_rss_gb: bytesToGib(process.memoryUsage().rss),
    ram_used_gb,
    ram_total_gb: bytesToGib(os.totalmem()),
    gpu_name: deviceVram?.gpu_name || gpu.name,
    vram_used_gb: Number.isFinite(Number(deviceVram?.vram_used_gb)) ? deviceVram.vram_used_gb : 0,
    vram_total_gb: deviceVram?.vram_total_gb || gpu.vram_gb || 0,
  };
}

/**
 * Wakes the samplers the moment a client comes back, rather than letting it read
 * the numbers from before the pause. Not awaited: the monitor asks again within
 * a couple of seconds, and this answer must not wait on a GPU query that can
 * take a second.
 */
function refreshTelemetryNow() {
  try {
    pollNvidiaVram(true);
    if (osPlatform === "darwin") {
      pollMacRam();
      pollMetalVram(true);
    } else {
      pollLlamaVram(true);
    }
  } catch (_) {
    /* a failed refresh only means the next scheduled sample answers instead */
  }
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  return `${(value / (1024 ** idx)).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function getPathInfo(label, targetPath, type = "file") {
  const exists = fs.existsSync(targetPath);
  return {
    label,
    path: targetPath,
    type,
    exists,
    ok: exists,
  };
}

function isDirWritable(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const testFile = path.join(dirPath, `.luke-ai-studio-write-test-${Date.now()}.tmp`);
    fs.writeFileSync(testFile, "ok", "utf8");
    fs.unlinkSync(testFile);
    return true;
  } catch (_) {
    return false;
  }
}

function getDirInfo(label, targetPath) {
  const exists = fs.existsSync(targetPath);
  const writable = exists ? isDirWritable(targetPath) : false;
  return {
    label,
    path: targetPath,
    type: "directory",
    exists,
    writable,
    ok: exists && writable,
  };
}

function getPathSize(targetPath) {
  try {
    if (!fs.existsSync(targetPath)) return 0;
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
    return fs.readdirSync(targetPath).reduce((sum, name) => sum + getPathSize(path.join(targetPath, name)), 0);
  } catch (_) {
    return 0;
  }
}

function getOpenVinoPythonCandidates() {
  const candidates = [];
  if (process.env.OPENVINO_PYTHON) candidates.push(process.env.OPENVINO_PYTHON);
  if (osPlatform === "win32") {
    candidates.push(path.join(ROOT, "app", "tools", "python-win", "python.exe"));
  } else {
    candidates.push(path.join(ROOT, "app", "tools", "openvino-venv-linux", "bin", "python"));
    candidates.push(path.join(ROOT, "app", "tools", "openvino-venv", "bin", "python")); // legacy fallback
  }
  return [...new Set(candidates)];
}

function getOpenVinoPython() {
  for (const candidate of getOpenVinoPythonCandidates()) {
    try {
      const result = spawnSync(candidate, [
        "-c",
        "import openvino, openvino_genai, PIL; print(openvino.__version__)",
      ], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
      if (result.status === 0) return candidate;
    } catch (_) {}
  }
  return null;
}

let cachedOpenVinoNpuInfo = null;

function getOpenVinoNpuInfo() {
  if (cachedOpenVinoNpuInfo) return cachedOpenVinoNpuInfo;

  if (osPlatform !== "win32" && osPlatform !== "linux") {
    cachedOpenVinoNpuInfo = { supported: false, reason: "OpenVINO NPU backend is supported on Windows and Linux Intel Core Ultra systems." };
    return cachedOpenVinoNpuInfo;
  }
  const python = getOpenVinoPython();
  if (!python) {
    const setupScript = osPlatform === "win32"
      ? "scripts/setup/setup-openvino-npu.ps1"
      : "bash scripts/setup/setup-openvino-npu.sh";
    cachedOpenVinoNpuInfo = {
      supported: false,
      reason: `OpenVINO GenAI runtime is not installed. Run ${setupScript} first.`,
    };
    return cachedOpenVinoNpuInfo;
  }
  try {
    const script = [
      "import json, openvino as ov",
      "core=ov.Core()",
      "devices=core.available_devices",
      "info={'devices':devices,'npu':None}",
      "if 'NPU' in devices:",
      "    info['npu']={'name':core.get_property('NPU','FULL_DEVICE_NAME'),'capabilities':core.get_property('NPU','OPTIMIZATION_CAPABILITIES')}",
      "print(json.dumps(info))",
    ].join("\n");
    const result = spawnSync(python, ["-c", script], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
    if (result.status !== 0) {
      cachedOpenVinoNpuInfo = { supported: false, python, reason: result.stderr.trim() || "OpenVINO NPU probe failed." };
      return cachedOpenVinoNpuInfo;
    }
    const info = JSON.parse(result.stdout.trim());
    if (!info.devices.includes("NPU")) {
      cachedOpenVinoNpuInfo = { supported: false, python, reason: `OpenVINO is installed, but NPU is not available. Devices: ${info.devices.join(", ")}` };
      return cachedOpenVinoNpuInfo;
    }
    cachedOpenVinoNpuInfo = { supported: true, platform: osPlatform, python, devices: info.devices, npu: info.npu };
    return cachedOpenVinoNpuInfo;
  } catch (err) {
    cachedOpenVinoNpuInfo = { supported: false, python, reason: err.message || String(err) };
    return cachedOpenVinoNpuInfo;
  }
}

function getOpenVinoModelInfo() {
  return OPENVINO_NPU_MODELS.map((model) => {
    const modelPath = path.join(OPENVINO_MODELS, model.folder);
    const requiredFiles = [
      path.join(modelPath, "model_index.json"),
      path.join(modelPath, "text_encoder", "openvino_model.xml"),
      path.join(modelPath, "unet", "openvino_model.xml"),
      path.join(modelPath, "vae_decoder", "openvino_model.xml"),
    ];
    const installed = requiredFiles.every((file) => fs.existsSync(file));
    return {
      ...model,
      filename: model.id,
      path: modelPath,
      installed,
      sizeBytes: getPathSize(modelPath),
      size: formatBytes(getPathSize(modelPath)),
      format: "OpenVINO",
    };
  });
}

function findOpenVinoModel(modelId) {
  return getOpenVinoModelInfo().find((model) => model.id === modelId || model.folder === modelId || model.name === modelId);
}

function pathInside(childPath, parentPath) {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

function checkPort(port) {
  return new Promise((resolve) => {
    const tester = net.createServer()
      .once("error", () => resolve({ port, available: false, inUse: true }))
      .once("listening", () => {
        tester.close(() => resolve({ port, available: true, inUse: false }));
      })
      .listen(port, "127.0.0.1");
  });
}

async function waitForPortAvailable(port, timeoutMs = 5000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const status = await checkPort(port);
    if (status.available) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

async function findAvailableBackendPort() {
  const preferred = await checkPort(PREFERRED_BACKEND_PORT);
  if (preferred.available) return PREFERRED_BACKEND_PORT;

  for (let port = 28088; port <= 28120; port += 1) {
    const candidate = await checkPort(port);
    if (candidate.available) {
      console.log(`  [backend] Preferred port ${PREFERRED_BACKEND_PORT} is busy; using ${port} instead.`);
      return port;
    }
  }

  throw new Error(`No free backend port found. Tried ${PREFERRED_BACKEND_PORT} and 28088-28120.`);
}

async function findAvailableLlmPort() {
  const preferred = await checkPort(PREFERRED_LLM_PORT);
  if (preferred.available) return PREFERRED_LLM_PORT;

  for (let port = 28121; port <= 28160; port += 1) {
    const candidate = await checkPort(port);
    if (candidate.available) {
      console.log(`  [llm] Preferred port ${PREFERRED_LLM_PORT} is busy; using ${port} instead.`);
      return port;
    }
  }

  throw new Error(`No free LLM port found. Tried ${PREFERRED_LLM_PORT} and 28121-28160.`);
}

async function findAvailableSpeechPort() {
  const preferred = await checkPort(PREFERRED_SPEECH_PORT);
  if (preferred.available) return PREFERRED_SPEECH_PORT;

  for (let port = 28161; port <= 28190; port += 1) {
    const candidate = await checkPort(port);
    if (candidate.available) {
      console.log(`  [speech] Preferred port ${PREFERRED_SPEECH_PORT} is busy; using ${port} instead.`);
      return port;
    }
  }

  throw new Error(`No free speech port found. Tried ${PREFERRED_SPEECH_PORT} and 28161-28190.`);
}

function getLlmBackend() {
  return getLlmBackendCandidates()[0] || null;
}

let cachedLlmBackendProbe = null;
let cachedLlmBackendProbeAt = 0;

function resolveSystemLlamaServer() {
  const configured = process.env.LOCALAI_LLM_SYSTEM_SERVER || process.env.LLAMA_SERVER_PATH || "";
  if (configured && fs.existsSync(configured)) return configured;
  return "";
}

function probeLlmBackend(backend) {
  if (!backend?.path || !fs.existsSync(backend.path)) {
    return {
      ...backend,
      installed: false,
      detected: false,
      devices: [],
      error: "Backend binary not installed.",
    };
  }

  try {
    const result = spawnSync(backend.path, ["--list-devices"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    const output = `${result.stdout || ""}\n${result.stderr || ""}`;
    const devices = parseLlamaDeviceList(output);
    const detected = backend.key === "cpu" || backend.key === "metal" || backend.key === "system" || devices.length > 0;
    return {
      ...backend,
      installed: true,
      detected,
      devices,
      device: devices[0] || null,
      error: result.status && !detected ? output.trim().slice(-600) : "",
    };
  } catch (err) {
    return {
      ...backend,
      installed: true,
      detected: backend.key === "cpu",
      devices: [],
      device: null,
      error: err.message || String(err),
    };
  }
}

function getAllLlmBackendCandidates() {
  const systemPath = resolveSystemLlamaServer();
  const candidates = [];
  const add = (key, backendPath, mode, portable = true) => {
    if (!backendPath) return;
    if (candidates.some((item) => item.path === backendPath)) return;
    candidates.push({ key, path: backendPath, mode, portable });
  };

  if (systemPath) add("system", systemPath, "System llama.cpp", false);
  if (osPlatform === "win32") {
    add("cuda", LLM_BACKEND_PATHS.winCuda, "Auto (CUDA/CPU)");
    add("hip", LLM_BACKEND_PATHS.winHip, "Auto (HIP/CPU)");
    add("vulkan", LLM_BACKEND_PATHS.winVulkan, "Auto (Vulkan/CPU)");
    add("sycl", LLM_BACKEND_PATHS.winSycl, "Auto (SYCL/CPU)");
    add("cpu", LLM_BACKEND_PATHS.winCpu, "CPU");
  } else if (osPlatform === "darwin") {
    add("metal", process.arch === "arm64" ? LLM_BACKEND_PATHS.macArm64 : LLM_BACKEND_PATHS.macX64, process.arch === "arm64" ? "Metal GPU" : "CPU");
  } else {
    add("cuda", LLM_BACKEND_PATHS.linuxCuda, "Auto (CUDA/CPU)");
    add("rocm", LLM_BACKEND_PATHS.linuxRocm, "Auto (ROCm/CPU)");
    add("sycl", LLM_BACKEND_PATHS.linuxSycl, "Auto (SYCL/CPU)");
    add("vulkan", LLM_BACKEND_PATHS.linuxVulkan, "Auto (Vulkan/CPU)");
    add("cpu", LLM_BACKEND_PATHS.linuxCpu, "CPU");
  }
  return candidates;
}

function getLlmBackendProbe(force = false) {
  const now = Date.now();
  if (!force && cachedLlmBackendProbe && now - cachedLlmBackendProbeAt < 60000) return cachedLlmBackendProbe;

  const probed = getAllLlmBackendCandidates().map(probeLlmBackend);
  const priority = osPlatform === "win32"
    ? { system: -1, cuda: 0, hip: 1, vulkan: 2, sycl: 3, metal: 4, cpu: 9 }
    : osPlatform === "darwin"
      ? { system: -1, metal: 0, cpu: 9 }
      : { system: -1, cuda: 0, rocm: 1, sycl: 2, cpu: 3, vulkan: 4 };

  const available = probed
    .filter((item) => item.installed && item.detected)
    .sort((a, b) => {
      if (osPlatform !== "linux") {
        if (a.key === "cpu" && b.key !== "cpu") return 1;
        if (b.key === "cpu" && a.key !== "cpu") return -1;
      }
      return (priority[a.key] ?? 8) - (priority[b.key] ?? 8);
    });

  cachedLlmBackendProbe = {
    generatedAt: new Date().toISOString(),
    candidates: probed,
    available,
    selected: available[0] || null,
  };
  cachedLlmBackendProbeAt = now;
  return cachedLlmBackendProbe;
}

function getLlmBackendCandidates() {
  const includeUndetectedGpu = process.env.LOCALAI_LLM_TRY_UNDETECTED_GPU === "1";
  const probe = getLlmBackendProbe();
  if (includeUndetectedGpu) {
    return probe.candidates.filter((item) => item.installed);
  }
  return probe.available;
}

/**
 * How to name the disk a model is read from: the volume name on macOS, the mount
 * point elsewhere. Used only in sentences.
 */
function describeVolumeLabel(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  const match = /^\/Volumes\/([^/]+)/.exec(resolved);
  if (match) return `the ${match[1]} volume`;
  return "the internal disk";
}

/**
 * The recorded architecture limit for the model at `modelPath`, as the row can
 * print it. "" when nothing is known, which is almost always.
 */
function describeBackendLimit(integrity) {
  try {
    const architecture = integrity && integrity.architecture ? integrity.architecture : "";
    if (!architecture) return null;
    const entry = backendArchLimits.forArchitecture(architecture);
    if (!entry) return null;
    return {
      architecture,
      seenAt: entry.seenAt,
      model: entry.model,
      message: backendArchLimits.describe(entry),
    };
  } catch (_) {
    return null;
  }
}

function getLlmModels() {
  try {
    return fs.readdirSync(LLM_MODELS)
      .filter((filename) => filename.toLowerCase().endsWith(".gguf"))
      .map((filename) => {
        const fullPath = path.join(LLM_MODELS, filename);
        const stats = fs.statSync(fullPath);
        const lower = filename.toLowerCase();
        const isProjector = lower.includes("mmproj");
        // A projector is not a model on its own, so it is not judged here;
        // everything else is checked for the two faults that make a file
        // impossible to load — blocks its metadata promises and does not
        // have, and weights that run past the end of the file.
        const integrity = isProjector
          ? { ok: true, checked: false, code: "skipped", reason: "a projector is loaded with its model" }
          : checkModelIntegrity(fullPath);
        return {
          filename,
          name: filename,
          sizeBytes: stats.size,
          size: formatBytes(stats.size),
          format: "GGUF",
          isProjector,
          integrity,
          // What this machine's backend has already proved it cannot load. A
          // warning next to the row, never a refusal: an upgraded binary, a
          // second backend or another quant can all make the attempt work.
          backendLimit: describeBackendLimit(isProjector ? null : integrity),
        };
      });
  } catch (_) {
    return [];
  }
}

function findExistingFile(candidates) {
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || "";
}

function getSpeechBackendCandidates() {
  if (osPlatform === "win32") {
    return [
      {
        key: "vulkan",
        label: "Vulkan GPU",
        mode: "whisper.cpp Vulkan GPU",
        cli: findExistingFile([SPEECH_BACKEND_PATHS.winVulkanCli, path.join(SPEECH_BACKEND_ROOT, "win", "vulkan", "main.exe")]),
        server: findExistingFile([SPEECH_BACKEND_PATHS.winVulkanServer, path.join(SPEECH_BACKEND_ROOT, "win", "vulkan", "server.exe")]),
        pathHint: path.join(SPEECH_BACKEND_ROOT, "win", "vulkan"),
      },
      {
        key: "cpu",
        label: "CPU",
        mode: "whisper.cpp CPU",
        cli: findExistingFile([SPEECH_BACKEND_PATHS.winCpuCli, SPEECH_BACKEND_PATHS.winCli, path.join(SPEECH_BACKEND_ROOT, "win", "cpu", "main.exe"), path.join(SPEECH_BACKEND_ROOT, "win", "main.exe")]),
        server: findExistingFile([SPEECH_BACKEND_PATHS.winCpuServer, SPEECH_BACKEND_PATHS.winServer, path.join(SPEECH_BACKEND_ROOT, "win", "cpu", "server.exe"), path.join(SPEECH_BACKEND_ROOT, "win", "server.exe")]),
        pathHint: path.join(SPEECH_BACKEND_ROOT, "win", "cpu"),
      },
    ];
  }
  if (osPlatform === "darwin") {
    return [
      {
        key: "metal",
        label: "Metal GPU",
        mode: "whisper.cpp Metal GPU",
        cli: findExistingFile([SPEECH_BACKEND_PATHS.macMetalCli, path.join(SPEECH_BACKEND_ROOT, "mac", "metal", "main")]),
        server: findExistingFile([SPEECH_BACKEND_PATHS.macMetalServer, path.join(SPEECH_BACKEND_ROOT, "mac", "metal", "server")]),
        pathHint: path.join(SPEECH_BACKEND_ROOT, "mac", "metal"),
      },
      {
        key: "cpu",
        label: "CPU",
        mode: "whisper.cpp CPU",
        cli: findExistingFile([SPEECH_BACKEND_PATHS.macCpuCli, SPEECH_BACKEND_PATHS.macCpuCpp, SPEECH_BACKEND_PATHS.macCpuMain, SPEECH_BACKEND_PATHS.macCli, path.join(SPEECH_BACKEND_ROOT, "mac", "whisper-cpp"), path.join(SPEECH_BACKEND_ROOT, "mac", "main")]),
        server: findExistingFile([SPEECH_BACKEND_PATHS.macCpuServer, SPEECH_BACKEND_PATHS.macServer, path.join(SPEECH_BACKEND_ROOT, "mac", "cpu", "server"), path.join(SPEECH_BACKEND_ROOT, "mac", "server")]),
        pathHint: path.join(SPEECH_BACKEND_ROOT, "mac", "cpu"),
      },
    ];
  }
  return [
    {
      key: "vulkan",
      label: "Vulkan GPU",
      mode: "whisper.cpp Vulkan GPU",
      cli: findExistingFile([SPEECH_BACKEND_PATHS.linuxVulkanCli, path.join(SPEECH_BACKEND_ROOT, "linux", "vulkan", "main")]),
      server: findExistingFile([SPEECH_BACKEND_PATHS.linuxVulkanServer, path.join(SPEECH_BACKEND_ROOT, "linux", "vulkan", "server")]),
      pathHint: path.join(SPEECH_BACKEND_ROOT, "linux", "vulkan"),
    },
    {
      key: "cpu",
      label: "CPU",
      mode: "whisper.cpp CPU",
      cli: findExistingFile([SPEECH_BACKEND_PATHS.linuxCpuCli, SPEECH_BACKEND_PATHS.linuxCli, path.join(SPEECH_BACKEND_ROOT, "linux", "cpu", "main"), path.join(SPEECH_BACKEND_ROOT, "linux", "main")]),
      server: findExistingFile([SPEECH_BACKEND_PATHS.linuxCpuServer, SPEECH_BACKEND_PATHS.linuxServer, path.join(SPEECH_BACKEND_ROOT, "linux", "cpu", "server"), path.join(SPEECH_BACKEND_ROOT, "linux", "server")]),
      pathHint: path.join(SPEECH_BACKEND_ROOT, "linux", "cpu"),
    },
  ];
}

function normalizeSpeechBackendPreference(value) {
  const raw = String(value || "auto").trim().toLowerCase();
  if (["auto", "cpu", "vulkan", "metal"].includes(raw)) return raw;
  return "auto";
}

function getSpeechBackend(preference = speechSettings.backendPreference) {
  const candidates = getSpeechBackendCandidates().map((candidate) => ({
    ...candidate,
    installed: Boolean(candidate.cli),
  }));
  const preferred = normalizeSpeechBackendPreference(preference);
  const selected = preferred === "auto"
    ? candidates.find((candidate) => candidate.installed) || candidates[candidates.length - 1]
    : candidates.find((candidate) => candidate.key === preferred) || candidates.find((candidate) => candidate.installed) || candidates[candidates.length - 1];
  return {
    ...(selected || { key: "cpu", label: "CPU", mode: "whisper.cpp CPU", cli: "", server: "" }),
    preference: preferred,
    candidates,
  };
}

function getSpeechModels() {
  const catalog = SPEECH_MODEL_CATALOG.map((model) => {
    const modelPath = path.join(SPEECH_MODELS, model.filename);
    const installed = fs.existsSync(modelPath);
    return {
      ...model,
      installed,
      sizeBytes: installed ? getPathSize(modelPath) : 0,
      localSize: installed ? formatBytes(getPathSize(modelPath)) : "",
      url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${model.filename}`,
    };
  });

  const known = new Set(catalog.map((model) => model.filename.toLowerCase()));
  let custom = [];
  try {
    custom = fs.readdirSync(SPEECH_MODELS)
      .filter((filename) => filename.toLowerCase().endsWith(".bin") && !known.has(filename.toLowerCase()))
      .map((filename) => {
        const sizeBytes = getPathSize(path.join(SPEECH_MODELS, filename));
        return {
          id: filename,
          name: filename,
          filename,
          size: formatBytes(sizeBytes),
          localSize: formatBytes(sizeBytes),
          sizeBytes,
          language: "Custom",
          installed: true,
          recommended: false,
          custom: true,
        };
      });
  } catch (_) {}
  return [...catalog, ...custom];
}

function resolveSpeechModel(value) {
  const raw = String(value || "").trim();
  const model = getSpeechModels().find((item) => item.id === raw || item.filename === raw) ||
    getSpeechModels().find((item) => item.installed);
  if (!model) throw serviceUnavailable("Download or import a Whisper model first.");
  const modelPath = path.join(SPEECH_MODELS, path.basename(model.filename));
  if (!pathInside(modelPath, SPEECH_MODELS) || !fs.existsSync(modelPath)) {
    throw serviceUnavailable(`Speech model is not installed: ${model.filename}`);
  }
  return { ...model, path: modelPath };
}

function getTtsManifestPath(filename) {
  const manifestPath = path.join(TTS_MODELS, path.basename(String(filename || "")));
  return pathInside(manifestPath, TTS_MODELS) ? manifestPath : "";
}

function readTtsManifest(filename) {
  const manifestPath = getTtsManifestPath(filename);
  if (!manifestPath || !fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (_) {
    return null;
  }
}

function installTtsCatalogModel(modelIdOrFilename) {
  const raw = String(modelIdOrFilename || "").trim();
  const catalogModel = TTS_MODEL_CATALOG.find((model) => model.id === raw || model.filename === raw) || TTS_MODEL_CATALOG[0];
  if (!catalogModel) throw new Error("Unknown TTS model.");
  const manifestPath = getTtsManifestPath(catalogModel.filename);
  const manifest = {
    ...catalogModel,
    installed: true,
    createdAt: new Date().toISOString(),
    notes: "Kokoro model files are cached under app/tts-cache by kokoro-js on first generation.",
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

function getTtsModels() {
  const catalog = TTS_MODEL_CATALOG.map((model) => {
    const manifest = readTtsManifest(model.filename);
    const installed = Boolean(manifest);
    const manifestPath = getTtsManifestPath(model.filename);
    const sizeBytes = installed ? getPathSize(manifestPath) : 0;
    return {
      ...model,
      ...(manifest || {}),
      installed,
      sizeBytes,
      localSize: installed ? formatBytes(sizeBytes) : "",
      url: `kokoro://install/${model.id}`,
    };
  });

  const known = new Set(catalog.map((model) => model.filename.toLowerCase()));
  let custom = [];
  try {
    custom = fs.readdirSync(TTS_MODELS)
      .filter((filename) => filename.toLowerCase().endsWith(".json") && !known.has(filename.toLowerCase()))
      .map((filename) => {
        const manifest = readTtsManifest(filename) || {};
        const sizeBytes = getPathSize(path.join(TTS_MODELS, filename));
        return {
          id: manifest.id || filename,
          name: manifest.name || filename,
          filename,
          modelId: manifest.modelId || "onnx-community/Kokoro-82M-v1.0-ONNX",
          dtype: manifest.dtype || "q8",
          format: manifest.format || "Kokoro ONNX",
          size: formatBytes(sizeBytes),
          localSize: formatBytes(sizeBytes),
          sizeBytes,
          installed: true,
          recommended: false,
          custom: true,
        };
      });
  } catch (_) {}
  return [...catalog, ...custom];
}

function resolveTtsModel(value) {
  const raw = String(value || "").trim();
  const model = getTtsModels().find((item) => item.id === raw || item.filename === raw) ||
    getTtsModels().find((item) => item.installed);
  if (!model) throw serviceUnavailable("Download or import a Kokoro TTS model from Model Manager first.");
  const manifestPath = getTtsManifestPath(model.filename);
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    throw serviceUnavailable(`TTS model is not installed: ${model.filename}`);
  }
  return { ...model, path: manifestPath };
}

function getTtsRuntimeStatus() {
  const nodeModules = path.join(TTS_RUNTIME, "node_modules");
  const installed = fs.existsSync(path.join(nodeModules, "kokoro-js"));
  return {
    installed: installed && fs.existsSync(TTS_WORKER),
    worker: TTS_WORKER,
    runtime: TTS_RUNTIME,
    cache: TTS_CACHE,
    backendMode: "Kokoro ONNX",
  };
}

function runExclusiveTtsOperation(operation) {
  const run = ttsOperationQueue.catch(() => {}).then(operation);
  ttsOperationQueue = run.catch(() => {});
  return run;
}

async function startTts(settings = {}) {
  const runtime = getTtsRuntimeStatus();
  if (!runtime.installed) {
    throw serviceUnavailable("Kokoro TTS runtime is not installed. Run scripts/setup/setup-tts for this platform.");
  }
  const model = resolveTtsModel(settings.model || ttsSettings.model);
  PORT_TTS = PREFERRED_TTS_PORT;
  ttsError = null;
  ttsReady = true;
  ttsSettings = {
    ...ttsSettings,
    model: model.filename,
    voice: settings.voice || ttsSettings.voice || "af_heart",
    speed: Math.max(0.5, Math.min(2, Number(settings.speed) || ttsSettings.speed || 1)),
    dtype: model.dtype || settings.dtype || ttsSettings.dtype || "q8",
    backendMode: runtime.backendMode,
  };
}

async function stopTts() {
  ttsReady = false;
  ttsError = null;
  ttsGenerationState = { active: false, phase: "", progress: 0, model: "", voice: "", output: "" };
}

function saveTtsOutput(result) {
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, "-");
  const base = `tts-${stamp}-${safeOutputName(result.voice || "voice")}`;
  const wavFilename = `${base}.wav`;
  const jsonFilename = `${base}.json`;
  const wavPath = path.join(TTS_OUTPUTS, wavFilename);
  fs.copyFileSync(result.wavPath, wavPath);
  const metadata = {
    text: result.text || "",
    model: result.model,
    modelName: result.modelName,
    voice: result.voice,
    voiceName: result.voiceName,
    speed: result.speed,
    durationMs: result.durationMs,
    sampleRate: result.sampleRate || 24000,
    createdAt,
    audioFile: wavFilename,
    metadata: jsonFilename,
    displayName: result.displayName || `${result.voiceName || result.voice} - ${createdAt}`,
  };
  fs.writeFileSync(path.join(TTS_OUTPUTS, jsonFilename), JSON.stringify(metadata, null, 2), "utf8");
  return {
    ...metadata,
    filename: jsonFilename,
    url: `/tts-outputs/${encodeURIComponent(wavFilename)}`,
  };
}

function listTtsOutputs() {
  try {
    return fs.readdirSync(TTS_OUTPUTS)
      .filter((file) => file.toLowerCase().endsWith(".json"))
      .map((file) => {
        const filePath = path.join(TTS_OUTPUTS, file);
        try {
          const metadata = JSON.parse(fs.readFileSync(filePath, "utf8"));
          const stat = fs.statSync(filePath);
          return {
            ...metadata,
            filename: file,
            displayName: metadata.displayName || metadata.text?.slice(0, 48) || metadata.audioFile || file,
            sizeBytes: stat.size,
            size: formatBytes(stat.size),
            modifiedAt: stat.mtime.toISOString(),
            createdAt: metadata.createdAt || stat.mtime.toISOString(),
            url: metadata.audioFile ? `/tts-outputs/${encodeURIComponent(metadata.audioFile)}` : "",
          };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  } catch (_) {
    return [];
  }
}

// ── macOS System Voice TTS (Thai & multilingual, no model download) ─────────
let systemTtsVoicesCache = { at: 0, voices: [] };

function getSystemTtsVoices(force = false) {
  if (process.platform !== "darwin") return [];
  const now = Date.now();
  if (!force && systemTtsVoicesCache.voices.length && now - systemTtsVoicesCache.at < 60000) {
    return systemTtsVoicesCache.voices;
  }
  try {
    const output = execSync("say -v ?", { encoding: "utf8", timeout: 20000, windowsHide: true });
    const voices = [];
    for (const rawLine of String(output).split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      const match = line.match(/^(.+?)\s{2,}([a-z]{2}_[A-Za-z0-9]{2,4})\s*(?:#\s*(.*))?$/i);
      if (!match) continue;
      const name = match[1].trim();
      const locale = match[2];
      if (!name || !locale) continue;
      voices.push({
        id: name,
        name,
        language: locale,
        gender: locale.toLowerCase().startsWith("th") ? "Thai" : "System",
        demo: (match[3] || "").trim(),
      });
    }
    if (voices.length) systemTtsVoicesCache = { at: now, voices };
  } catch (err) {
    console.error("  [tts] Failed to list macOS system voices:", err.message || String(err));
  }
  return systemTtsVoicesCache.voices;
}

function getSystemTtsStatus(force = false) {
  const voices = getSystemTtsVoices(force);
  return {
    available: process.platform === "darwin",
    platform: process.platform,
    engine: "macos-say",
    label: "macOS System Voice",
    voices,
    thaiVoices: voices.filter((voice) => String(voice.language).toLowerCase().startsWith("th")),
  };
}

function readWavDurationMs(wavPath) {
  try {
    const fd = fs.openSync(wavPath, "r");
    const header = Buffer.alloc(44);
    fs.readSync(fd, header, 0, 44, 0);
    fs.closeSync(fd);
    const byteRate = header.readUInt32LE(28) || 1;
    const dataSize = header.readUInt32LE(40);
    if (byteRate > 0 && dataSize > 0) return Math.round((dataSize / byteRate) * 1000);
  } catch (_) { /* best effort */ }
  return 0;
}

function synthesizeSystemTts(text, options = {}) {
  return new Promise((resolve, reject) => {
    const cleanedText = String(text || "").trim();
    if (!cleanedText) {
      const err = new Error("Enter text to synthesize.");
      err.statusCode = 400;
      reject(err);
      return;
    }
    if (cleanedText.length > 5000) {
      const err = new Error("TTS text is too long. Limit is 5000 characters.");
      err.statusCode = 400;
      reject(err);
      return;
    }
    if (process.platform !== "darwin") {
      const err = new Error("System Voice TTS is only available on macOS. Use Kokoro on this platform.");
      err.statusCode = 400;
      reject(err);
      return;
    }
    const voices = getSystemTtsVoices();
    const requestedVoice = String(options.voice || "").trim();
    const voiceInfo = voices.find((voice) => voice.name === requestedVoice);
    if (!voiceInfo) {
      const err = new Error(requestedVoice
        ? `System voice "${requestedVoice}" is not installed on this Mac.`
        : "Select a system voice first.");
      err.statusCode = 400;
      reject(err);
      return;
    }
    const speed = Math.max(0.5, Math.min(2, Number(options.speed) || 1));
    const rate = Math.max(80, Math.min(400, Math.round(175 * speed)));
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tempWav = path.join(TTS_OUTPUTS, `.system-tts-${stamp}.wav`);
    const proc = spawn("say", [
      "-v", voiceInfo.name,
      "-r", String(rate),
      "-o", tempWav,
      "--data-format=LEI16@22050",
      cleanedText,
    ], { stdio: "pipe", windowsHide: true });
    let stderrText = "";
    proc.stderr.on("data", (chunk) => { stderrText += chunk.toString(); });
    proc.on("error", (err) => {
      try { fs.unlinkSync(tempWav); } catch (_) { /* not created */ }
      const wrapped = new Error(`macOS 'say' command failed to start: ${err.message}`);
      wrapped.statusCode = 500;
      reject(wrapped);
    });
    proc.on("close", (code) => {
      const wavExists = fs.existsSync(tempWav) && fs.statSync(tempWav).size > 44;
      if (code !== 0 || !wavExists) {
        try { if (fs.existsSync(tempWav)) fs.unlinkSync(tempWav); } catch (_) { /* ignore */ }
        const detail = stderrText.trim().slice(0, 300);
        const err = new Error(`macOS system voice generation failed${code ? ` (exit ${code})` : ""}${detail ? `: ${detail}` : "."}`);
        err.statusCode = 500;
        reject(err);
        return;
      }
      try {
        const result = saveTtsOutput({
          wavPath: tempWav,
          text: cleanedText,
          model: "macos-system",
          modelName: `macOS System Voice (${voiceInfo.language})`,
          voice: voiceInfo.name,
          voiceName: `${voiceInfo.name} (${voiceInfo.language})`,
          speed,
          durationMs: readWavDurationMs(tempWav),
          sampleRate: 22050,
          displayName: `${voiceInfo.name} (${voiceInfo.language}) System Voice`,
        });
        resolve(result);
      } catch (err) {
        reject(err);
      } finally {
        try { fs.unlinkSync(tempWav); } catch (_) { /* ignore */ }
      }
    });
  });
}

function synthesizeTts(text, options = {}) {
  return new Promise((resolve, reject) => {
    const cleanedText = String(text || "").trim();
    if (!cleanedText) {
      reject(new Error("Enter text to synthesize."));
      return;
    }
    if (cleanedText.length > 5000) {
      reject(new Error("TTS text is too long. Limit is 5000 characters for V1."));
      return;
    }
    const runtime = getTtsRuntimeStatus();
    if (!runtime.installed) {
      reject(serviceUnavailable("Kokoro TTS runtime is not installed."));
      return;
    }
    const model = resolveTtsModel(options.model || ttsSettings.model);
    const voice = String(options.voice || ttsSettings.voice || "af_heart");
    const voiceInfo = TTS_VOICES.find((item) => item.id === voice) || { id: voice, name: voice };
    const speed = Math.max(0.5, Math.min(2, Number(options.speed) || ttsSettings.speed || 1));
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const tempWav = path.join(TTS_OUTPUTS, `.tts-${stamp}.wav`);
    const payload = {
      text: cleanedText,
      modelId: model.modelId || "onnx-community/Kokoro-82M-v1.0-ONNX",
      dtype: model.dtype || "q8",
      voice,
      speed,
      output: tempWav,
      cacheDir: TTS_CACHE,
    };

    ttsGenerationState = {
      active: true,
      phase: "Generating speech...",
      progress: -1,
      model: model.filename,
      voice,
      output: "",
    };

    const startedAt = Date.now();
    const proc = spawn(process.execPath, [TTS_WORKER], {
      cwd: ROOT,
      stdio: "pipe",
      windowsHide: true,
      env: {
        ...process.env,
        NODE_PATH: path.join(TTS_RUNTIME, "node_modules"),
        TTS_RUNTIME,
      },
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (data) => { stdout += data.toString(); });
    proc.stderr.on("data", (data) => {
      stderr += data.toString();
      process.stderr.write("  [tts] " + data.toString());
    });
    proc.on("error", (err) => {
      ttsGenerationState = { active: false, phase: "Failed", progress: 0, model: model.filename, voice, output: "" };
      reject(err);
    });
    proc.on("exit", (code) => {
      ttsGenerationState = { active: false, phase: code === 0 ? "Complete" : "Failed", progress: code === 0 ? 100 : 0, model: model.filename, voice, output: "" };
      if (code !== 0) {
        try { fs.unlinkSync(tempWav); } catch (_) {}
        const message = (stderr || stdout || `Kokoro TTS exited with code ${code}`).trim().slice(-1400);
        ttsError = message;
        reject(new Error(message));
        return;
      }
      try {
        const workerResult = JSON.parse(stdout.trim() || "{}");
        if (!workerResult.ok || !fs.existsSync(tempWav)) {
          throw new Error(workerResult.error || "Kokoro TTS did not produce a WAV file.");
        }
        const saved = saveTtsOutput({
          text: cleanedText,
          model: model.filename,
          modelName: model.name,
          voice,
          voiceName: voiceInfo.name,
          speed,
          durationMs: Date.now() - startedAt,
          sampleRate: workerResult.sampleRate || 24000,
          wavPath: tempWav,
          displayName: `${voiceInfo.name || voice} - ${cleanedText.slice(0, 40)}`,
        });
        try { fs.unlinkSync(tempWav); } catch (_) {}
        ttsError = null;
        resolve(saved);
      } catch (err) {
        try { fs.unlinkSync(tempWav); } catch (_) {}
        ttsError = err.message || String(err);
        reject(err);
      }
    });
    proc.stdin.end(JSON.stringify(payload));
  });
}

function runExclusiveSpeechOperation(operation) {
  const run = speechOperationQueue.catch(() => {}).then(operation);
  speechOperationQueue = run.catch(() => {});
  return run;
}

function tryAutoInstallSpeechBackend() {
  if (process.env.AUTO_SETUP_SPEECH === "0") return { ok: false, skipped: true, message: "AUTO_SETUP_SPEECH=0" };
  if (osPlatform !== "darwin" && osPlatform !== "linux") return { ok: false, skipped: true, message: "Unsupported platform" };
  const setupScript = path.join(ROOT, "scripts", "setup", "setup-whisper.sh");
  if (!fs.existsSync(setupScript)) return { ok: false, skipped: true, message: `Missing ${setupScript}` };
  try {
    const result = spawnSync("bash", [setupScript], { cwd: ROOT, encoding: "utf8", timeout: 15 * 60 * 1000, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: result.status === 0, status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

function ensureSpeechBackendInstalled(preference = speechSettings.backendPreference) {
  let backend = getSpeechBackend(preference);
  if (backend.cli) return backend;
  const attempted = tryAutoInstallSpeechBackend();
  backend = getSpeechBackend(preference);
  if (backend.cli) return backend;
  const details = attempted?.stderr || attempted?.stdout || attempted?.message || attempted?.error || "";
  const extra = details ? ` Setup output: ${String(details).trim().slice(-900)}` : "";
  throw serviceUnavailable(`${backend.label || "Selected"} whisper.cpp backend is not installed. The app tried to repair it automatically but no compatible binary was found at ${backend.pathHint || "app/speech-backend"}.${extra} On macOS, run scripts/setup/setup-whisper.sh or install Homebrew whisper-cpp, then relaunch.`);
}

async function startSpeech(settings = {}) {
  const backendPreference = normalizeSpeechBackendPreference(settings.backendPreference || speechSettings.backendPreference);
  const backend = ensureSpeechBackendInstalled(backendPreference);
  const model = resolveSpeechModel(settings.model);
  PORT_SPEECH = await findAvailableSpeechPort();
  speechError = null;
  speechReady = true;
  speechSettings = {
    ...speechSettings,
    model: model.filename,
    language: settings.language || speechSettings.language || "auto",
    threads: Math.max(1, Math.min(32, Number(settings.threads) || speechSettings.threads || 4)),
    backendPreference,
    backendBinary: path.basename(backend.cli),
    backendMode: backend.mode,
  };
}

async function stopSpeech() {
  speechReady = false;
  speechError = null;
  speechTranscriptionState = { active: false, phase: "", progress: 0, model: "", filename: "" };
}

function readBinaryBody(req, limitBytes = 250 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > limitBytes) {
        reject(new Error(`Audio file is too large. Limit is ${Math.round(limitBytes / (1024 * 1024))} MB.`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function isWaveBuffer(buffer) {
  return buffer?.length > 44 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE";
}

function saveTranscript(result) {
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, "-");
  const base = `transcript-${stamp}-${safeOutputName(result.sourceFilename || "audio")}`;
  const textFilename = `${base}.txt`;
  const jsonFilename = `${base}.json`;
  fs.writeFileSync(path.join(TRANSCRIPTIONS, textFilename), result.text || "", "utf8");
  const metadata = {
    ...result,
    createdAt,
    textFile: textFilename,
    metadata: jsonFilename,
  };
  fs.writeFileSync(path.join(TRANSCRIPTIONS, jsonFilename), JSON.stringify(metadata, null, 2), "utf8");
  return metadata;
}

function listTranscriptions() {
  try {
    return fs.readdirSync(TRANSCRIPTIONS)
      .filter((file) => file.toLowerCase().endsWith(".json"))
      .map((file) => {
        const filePath = path.join(TRANSCRIPTIONS, file);
        try {
          const metadata = JSON.parse(fs.readFileSync(filePath, "utf8"));
          const stat = fs.statSync(filePath);
          return {
            ...metadata,
            filename: file,
            displayName: metadata.sourceFilename || metadata.textFile || file,
            sizeBytes: stat.size,
            size: formatBytes(stat.size),
            modifiedAt: stat.mtime.toISOString(),
            createdAt: metadata.createdAt || stat.mtime.toISOString(),
            url: `/transcriptions/${encodeURIComponent(file)}`,
            textUrl: metadata.textFile ? `/transcriptions/${encodeURIComponent(metadata.textFile)}` : "",
          };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  } catch (_) {
    return [];
  }
}

function transcribeWavBuffer(buffer, options = {}) {
  return new Promise((resolve, reject) => {
    if (!isWaveBuffer(buffer)) {
      reject(clientError("Speech transcription currently accepts WAV audio only."));
      return;
    }
    const backendPreference = normalizeSpeechBackendPreference(options.backendPreference || speechSettings.backendPreference);
    let backend;
    try {
      backend = ensureSpeechBackendInstalled(backendPreference);
    } catch (err) {
      reject(err);
      return;
    }
    const model = resolveSpeechModel(options.model || speechSettings.model);
    // language reaches the whisper command line as the value of -l, and it
    // comes from the request (or settings saved by one). A value that starts
    // with "-" would be read by the child as another option; control
    // characters would corrupt the process's own error output. Constrain,
    // don't fail: fall back to auto.
    const languageRaw = String(
      options.language || speechSettings.language || "auto"
    ).trim();
    const language =
      languageRaw &&
      !languageRaw.startsWith("-") &&
      !/[\u0000-\u001f]/.test(languageRaw)
        ? languageRaw
        : "auto";
    const sourceFilename = safeOutputName(options.filename || "recording.wav") || "recording.wav";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const tempBase = path.join(TRANSCRIPTIONS, `.speech-${stamp}-${sourceFilename.replace(/\.[^.]+$/, "")}`);
    const wavPath = `${tempBase}.wav`;
    const outBase = `${tempBase}-out`;
    fs.writeFileSync(wavPath, buffer);

    speechTranscriptionState = {
      active: true,
      phase: "Transcribing audio...",
      progress: -1,
      model: model.filename,
      filename: sourceFilename,
    };

    const args = [
      "-m", model.path,
      "-f", wavPath,
      "-otxt",
      "-oj",
      "-of", outBase,
      "-t", String(Math.max(1, Math.min(32, Number(options.threads) || speechSettings.threads || 4))),
    ];
    if (language && language !== "auto") {
      args.push("-l", language);
    } else {
      args.push("-l", "auto");
    }
    if (options.translate) {
      args.push("-tr");
    }

    const startedAt = Date.now();
    console.log("  [speech] Starting:", backend.cli, args.join(" "));
    const proc = spawn(backend.cli, args, {
      stdio: "pipe",
      windowsHide: true,
      env: {
        ...process.env,
        ...(osPlatform === "win32" ? { PATH: path.dirname(backend.cli) + (process.env.PATH ? `;${process.env.PATH}` : "") } : {}),
        ...(osPlatform === "linux" ? { LD_LIBRARY_PATH: path.dirname(backend.cli) + (process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : "") } : {}),
        ...(osPlatform === "darwin" ? { DYLD_LIBRARY_PATH: path.dirname(backend.cli) + (process.env.DYLD_LIBRARY_PATH ? `:${process.env.DYLD_LIBRARY_PATH}` : "") } : {}),
      },
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (data) => {
      stdout += data.toString();
      process.stdout.write("  [speech] " + data.toString());
    });
    proc.stderr.on("data", (data) => {
      stderr += data.toString();
      process.stderr.write("  [speech-err] " + data.toString());
    });
    proc.on("exit", (code) => {
      try { fs.unlinkSync(wavPath); } catch (_) {}
      speechTranscriptionState = { active: false, phase: code === 0 ? "Complete" : "Failed", progress: code === 0 ? 100 : 0, model: model.filename, filename: sourceFilename };
      if (code !== 0) {
        const message = (stderr || stdout || `whisper.cpp exited with code ${code}`).trim().slice(-1200);
        speechError = message;
        reject(new Error(message));
        return;
      }
      const txtPath = `${outBase}.txt`;
      const jsonPath = `${outBase}.json`;
      const text = fs.existsSync(txtPath) ? fs.readFileSync(txtPath, "utf8").trim() : stdout.trim();
      let raw = null;
      try {
        raw = fs.existsSync(jsonPath) ? JSON.parse(fs.readFileSync(jsonPath, "utf8")) : null;
      } catch (_) {}
      try { fs.unlinkSync(txtPath); } catch (_) {}
      try { fs.unlinkSync(jsonPath); } catch (_) {}
      const saved = saveTranscript({
        text,
        model: model.filename,
        modelName: model.name,
        language,
        backend: backend.key,
        backendMode: backend.mode,
        sourceFilename,
        durationMs: Date.now() - startedAt,
        raw,
      });
      speechError = null;
      resolve(saved);
    });
  });
}

function pingLlmReady(expectedModel = "") {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT_LLM}/v1/models`, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 500) {
          resolve(false);
          return;
        }
        if (!expectedModel) {
          resolve(true);
          return;
        }
        try {
          const parsed = JSON.parse(body || "{}");
          const servedIds = Array.isArray(parsed.data)
            ? parsed.data.map((item) => String(item.id || item.model || ""))
            : [];
          const expectedBase = path.basename(expectedModel).toLowerCase();
          resolve(servedIds.some((id) => {
            const lower = id.toLowerCase();
            return lower === expectedBase || lower.includes(expectedBase);
          }));
        } catch (_) {
          resolve(false);
        }
      });
    });
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

async function waitForLlmReady(maxAttempts = 240, expectedProc = llmProc, expectedModel = "") {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (!expectedProc || llmProc !== expectedProc) throw new Error(llmError || "llama.cpp exited during startup.");
    if (await pingLlmReady(expectedModel)) {
      llmReady = true;
      llmModelLoadingBytes = 0;
      noteEngineUsed("text");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`llama.cpp did not become ready within ${Math.round(maxAttempts / 120)} minutes.`);
}

function waitForChildExit(proc, timeoutMs) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      resolve(true);
      return;
    }
    let done = false;
    const finish = (exited) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      proc.off("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    proc.once("exit", onExit);
  });
}

async function killLlm() {
  llmReady = false;
  llmModelLoadingBytes = 0;
  // Nothing is resident, so no slot is serving either.
  activeTextProfileId = null;
  llmSettings.supportsVision = false;
  llmSettings.visionMode = "none";
  llmSettings.visionStatus = "Projector not loaded";
  llmSettings.mmproj = null;
  // Nothing is serving any more, so no tool can be called: a stale `true` here
  // would tell an offline coding agent the opposite of the truth.
  llmSettings.toolCalling = false;
  if (!llmProc) {
    await waitForPortAvailable(PORT_LLM, 1500);
    return;
  }

  const proc = llmProc;
  const procPort = PORT_LLM;
  llmProc = null;

  try { proc.kill("SIGTERM"); } catch (_) {}
  const exitedAfterTerm = await waitForChildExit(proc, 2500);
  if (!exitedAfterTerm) {
    try { proc.kill("SIGKILL"); } catch (_) {}
    await waitForChildExit(proc, 2500);
  }

  const released = await waitForPortAvailable(procPort, 5000);
  if (!released) {
    console.warn(`  [llm] Port ${procPort} is still busy after stopping llama.cpp.`);
  }
}

function getSetupPaths() {
  const appDir = path.join(ROOT, "app");
  if (osPlatform === "win32") {
    return {
      node: path.join(appDir, "tools", "node-win", "node.exe"),
      npm: path.join(appDir, "tools", "node-win", "npm.cmd"),
      distIndex: path.join(DIST, "index.html"),
      cudaBackend: BACKEND_PATHS.cuda,
      vulkanBackend: BACKEND_PATHS.vulkan,
      cpuBackend: BACKEND_PATHS.cpu,
      models: MODELS,
      outputs: OUTPUTS,
      chatHistory: CHAT_HISTORY,
      transcriptions: TRANSCRIPTIONS,
      ttsOutputs: TTS_OUTPUTS,
    };
  } else if (osPlatform === "darwin") {
    return {
      node: path.join(appDir, "tools", "node-mac", "bin", "node"),
      npm: path.join(appDir, "tools", "node-mac", "bin", "npm"),
      distIndex: path.join(DIST, "index.html"),
      macBackend: BACKEND_PATHS.mac,
      models: MODELS,
      outputs: OUTPUTS,
      chatHistory: CHAT_HISTORY,
      transcriptions: TRANSCRIPTIONS,
      ttsOutputs: TTS_OUTPUTS,
    };
  } else {
    // Linux / WSL
    return {
      node: path.join(appDir, "tools", "node-linux", "bin", "node"),
      npm: path.join(appDir, "tools", "node-linux", "bin", "npm"),
      distIndex: path.join(DIST, "index.html"),
      linuxCpuBackend: BACKEND_PATHS.linuxCpu,
      linuxVulkanBackend: BACKEND_PATHS.linuxVulkan,
      linuxRocmBackend: BACKEND_PATHS.linuxRocm,
      models: MODELS,
      outputs: OUTPUTS,
      chatHistory: CHAT_HISTORY,
      transcriptions: TRANSCRIPTIONS,
      ttsOutputs: TTS_OUTPUTS,
    };
  }
}

async function getHealth() {
  const paths = getSetupPaths();
  const checks = [
    getPathInfo("Portable Node.js", paths.node),
    getPathInfo("Portable npm", paths.npm),
    getPathInfo("Frontend build", paths.distIndex),
    getDirInfo("Models folder", paths.models),
    getDirInfo("Outputs folder", paths.outputs),
    getDirInfo("Chat history folder", paths.chatHistory),
    getDirInfo("Transcriptions folder", paths.transcriptions),
    getDirInfo("TTS outputs folder", paths.ttsOutputs),
  ];

  if (osPlatform === "win32") {
    checks.push(getPathInfo("CUDA backend", paths.cudaBackend));
    checks.push(getPathInfo("Vulkan backend", paths.vulkanBackend));
    checks.push(getPathInfo("CPU backend", paths.cpuBackend));
  } else if (osPlatform === "darwin") {
    checks.push(getPathInfo("Mac backend", paths.macBackend));
  } else {
    checks.push(getPathInfo("Linux CPU backend", paths.linuxCpuBackend));
    checks.push(getPathInfo("Linux Vulkan backend", paths.linuxVulkanBackend));
    checks.push(getPathInfo("Linux ROCm backend", paths.linuxRocmBackend));
  }

  let backendInstalled = false;
  if (osPlatform === "win32") {
    backendInstalled = checks.find((check) => check.label === "CUDA backend")?.exists ||
      checks.find((check) => check.label === "Vulkan backend")?.exists ||
      checks.find((check) => check.label === "CPU backend")?.exists;
  } else if (osPlatform === "darwin") {
    backendInstalled = checks.find((check) => check.label === "Mac backend")?.exists;
  } else {
    backendInstalled =
      checks.find((check) => check.label === "Linux CPU backend")?.exists ||
      checks.find((check) => check.label === "Linux CPU backend")?.exists ||
      checks.find((check) => check.label === "Linux Vulkan backend")?.exists ||
      checks.find((check) => check.label === "Linux ROCm backend")?.exists;
  }

  const criticalOk = checks
    .filter((check) => !["CUDA backend", "Vulkan backend", "CPU backend", "Linux CPU backend", "Linux Vulkan backend", "Linux ROCm backend", "Mac backend"].includes(check.label))
    .every((check) => check.ok) && backendInstalled;

  const ports = {
    frontend: { ...(await checkPort(PORT_FRONTEND)), expectedInUse: true },
    backend: { ...(await checkPort(PORT_BACKEND)), expectedInUse: backendProc !== null || openvinoProc !== null },
  };
  ports.frontend.ok = !ports.frontend.available;
  ports.backend.preferred = PREFERRED_BACKEND_PORT;
  ports.backend.selected = PORT_BACKEND;
  // Never hard-coded true: `checkPort` only says whether something holds the
  // port. A stranger on 8080 is exactly the case that produced a raw HTTP 405
  // in the Generator, so the report has to distinguish "our backend" from
  // "something", and say which.
  ports.backend.serving = await pingBackendReady();
  // "Nothing is running" and "our backend is running but has not answered yet"
  // are different situations and only one of them is a fault.
  ports.backend.expected = ports.backend.expectedInUse;

  const issues = checks
    .filter((check) => !check.ok && !["CUDA backend", "Vulkan backend", "CPU backend", "Linux CPU backend", "Linux Vulkan backend", "Linux ROCm backend", "Mac backend"].includes(check.label))
    .map((check) => `${check.label} is missing or not writable.`);
  if (!backendInstalled) {
    issues.push(`No ${osPlatform === "win32" ? "Windows" : osPlatform === "darwin" ? "macOS" : "Linux"} backend binary is installed.`);
  }
  const source = readRuntimeSource();
  const frontendBuild = getDistBuildInfo();
  return {
    // Deliberately yes: the backend is started on demand, so a machine that has
    // not generated an image yet is healthy. `ports.backend.serving` says the
    // rest, and the Generator reports a real failure when one happens.
    ok: criticalOk,
    build: SERVER_BUILD,
    root: ROOT,
    // The checkout this process runs from, and the commit the served bundle was
    // built from. When they differ, `frontend.stale` says so and the sidebar
    // shows the repair command instead of the user re-reading release notes.
    source,
    frontend: {
      ...(frontendBuild || {}),
      // Unknown is not the same as stale: a dist without a stamp proves nothing.
      stale: Boolean(frontendBuild && source.available && frontendBuild.commit && frontendBuild.commit !== source.commit),
      sourceCommit: source.available ? source.shortCommit : "",
    },
    process: {
      ...PROCESS_SOURCE,
      restartRequired: Boolean(PROCESS_SOURCE.available && source.available
        && PROCESS_SOURCE.commit !== source.commit),
    },
    restartRequired: Boolean(PROCESS_SOURCE.available && source.available
      && PROCESS_SOURCE.commit !== source.commit),
    platform: osPlatform,
    checks,
    ports,
    backend: {
      ready: backendReady || openvinoReady,
      running: backendProc !== null || openvinoProc !== null,
      error: backendError,
      settings: currentSettings,
      options: getBackendOptions(),
    },
    models: {
      count: fs.existsSync(MODELS) ? fs.readdirSync(MODELS).filter(isModelFile).length : 0,
      totalBytes: getPathSize(MODELS),
      totalSize: formatBytes(getPathSize(MODELS)),
    },
    outputs: {
      count: fs.existsSync(OUTPUTS) ? fs.readdirSync(OUTPUTS).filter((file) => file.toLowerCase().endsWith(".json")).length : 0,
      totalBytes: getPathSize(OUTPUTS),
      totalSize: formatBytes(getPathSize(OUTPUTS)),
    },
    chat: {
      count: fs.existsSync(CHAT_HISTORY) ? fs.readdirSync(CHAT_HISTORY).filter((file) => file.toLowerCase().endsWith(".json")).length : 0,
      totalBytes: getPathSize(CHAT_HISTORY),
      totalSize: formatBytes(getPathSize(CHAT_HISTORY)),
    },
    speech: {
      transcriptions: fs.existsSync(TRANSCRIPTIONS) ? fs.readdirSync(TRANSCRIPTIONS).filter((file) => file.toLowerCase().endsWith(".json")).length : 0,
      totalBytes: getPathSize(TRANSCRIPTIONS),
      totalSize: formatBytes(getPathSize(TRANSCRIPTIONS)),
    },
    tts: {
      models: fs.existsSync(TTS_MODELS) ? fs.readdirSync(TTS_MODELS).filter((file) => file.toLowerCase().endsWith(".json")).length : 0,
      outputs: fs.existsSync(TTS_OUTPUTS) ? fs.readdirSync(TTS_OUTPUTS).filter((file) => file.toLowerCase().endsWith(".json")).length : 0,
      runtimeInstalled: getTtsRuntimeStatus().installed,
      totalBytes: getPathSize(TTS_MODELS) + getPathSize(TTS_OUTPUTS) + getPathSize(TTS_CACHE),
      totalSize: formatBytes(getPathSize(TTS_MODELS) + getPathSize(TTS_OUTPUTS) + getPathSize(TTS_CACHE)),
    },
    issues,
  };
}

function addCleanupCandidate(candidates, id, targetPath, reason, options = {}) {
  if (!fs.existsSync(targetPath)) return;
  if (!options.allowUserData && (
    pathInside(targetPath, MODELS) ||
    pathInside(targetPath, OUTPUTS) ||
    pathInside(targetPath, CHAT_HISTORY) ||
    pathInside(targetPath, TRANSCRIPTIONS) ||
    pathInside(targetPath, TTS_MODELS) ||
    pathInside(targetPath, TTS_OUTPUTS)
  )) return;
  const sizeBytes = getPathSize(targetPath);
  candidates.push({
    id,
    path: targetPath,
    name: path.basename(targetPath),
    reason,
    sizeBytes,
    size: formatBytes(sizeBytes),
  });
}

function getCleanupCandidates() {
  const candidates = [];
  const toolsDir = path.join(ROOT, "app", "tools");
  const frontendDir = path.join(ROOT, "app", "frontend");
  addCleanupCandidate(candidates, "scratch-invalid", path.join(ROOT, "scratch_invalid.txt"), "Scratch/debug file.");
  addCleanupCandidate(candidates, "vite-cache", path.join(frontendDir, "node_modules", ".vite"), "Vite dependency cache; it can be regenerated.");

  if (fs.existsSync(toolsDir)) {
    for (const item of fs.readdirSync(toolsDir)) {
      const itemPath = path.join(toolsDir, item);
      if (item.toLowerCase().endsWith(".zip")) {
        addCleanupCandidate(candidates, `setup-zip-${item}`, itemPath, "Setup download archive.");
      } else if (/^sd-.+-temp$/i.test(item)) {
        addCleanupCandidate(candidates, `setup-temp-${item}`, itemPath, "Temporary backend extraction folder.");
      }
    }
  }

  // A backend upgrade leaves the previous build behind — see
  // backend-leftovers.cjs. Nobody looks in app/llm-backend, and on macOS each
  // one carries the Metal shaders, so they are offered here by name and size
  // rather than deleted on the user's behalf.
  for (const leftover of findBackendLeftovers(path.join(ROOT, "app", "llm-backend"))) {
    addCleanupCandidate(
      candidates,
      `backend-leftover-${path.relative(ROOT, leftover).replace(/[^a-zA-Z0-9]+/g, "-").replace(/-+$/, "")}`,
      leftover,
      "A previous llama.cpp backend left behind by an upgrade; it can be downloaded again.",
    );
  }

  if (fs.existsSync(MODELS)) {
    for (const item of fs.readdirSync(MODELS)) {
      if (item.toLowerCase().endsWith(".part") || item.toLowerCase().endsWith(".tmp")) {
        addCleanupCandidate(candidates, `partial-model-${item}`, path.join(MODELS, item), "Incomplete model download/import file.", { allowUserData: true });
      }
    }
  }

  return candidates.sort((a, b) => b.sizeBytes - a.sizeBytes);
}

function cleanupSelected(ids = []) {
  const allowed = new Map(getCleanupCandidates().map((candidate) => [candidate.id, candidate]));
  const deleted = [];
  for (const id of ids) {
    const candidate = allowed.get(id);
    if (!candidate) continue;
    if (!fs.existsSync(candidate.path)) continue;
    const stat = fs.statSync(candidate.path);
    if (stat.isDirectory()) {
      fs.rmSync(candidate.path, { recursive: true, force: true });
    } else {
      fs.unlinkSync(candidate.path);
    }
    deleted.push(candidate);
  }
  return deleted;
}

function hasNvidiaGpu() {
  const info = getGpuInfo().name.toLowerCase();
  if (info.includes("nvidia")) return true;
  try {
    execSync("nvidia-smi", { stdio: "ignore" });
    return true;
  } catch (_) {
    return false;
  }
}

function hasAmdGpu() {
  const info = getGpuInfo().name.toLowerCase();
  return info.includes("amd") || info.includes("advanced micro devices") || info.includes("radeon");
}

// Detect whether we are running inside WSL2 (Windows Subsystem for Linux).
// WSL2's GPU paravirtualization (GPU-PV) only exposes a D3D12/DirectX interface
// to Linux. Vulkan hardware passthrough is only supported for NVIDIA (via CUDA).
// Intel Arc and AMD GPUs in WSL2 fall back to llvmpipe (CPU software rendering).
function isRunningInWSL() {
  if (osPlatform !== "linux") return false;
  try {
    const procVersion = fs.readFileSync("/proc/version", "utf8").toLowerCase();
    return procVersion.includes("microsoft") || procVersion.includes("wsl");
  } catch (_) {
    return false;
  }
}

function getVulkanUnavailableReason() {
  if (osPlatform === "win32" && !hasVulkanRuntime()) {
    return "The Vulkan runtime (vulkan-1.dll) is missing. Install or update your GPU vendor driver with Vulkan support, then run setup again so the Vulkan backend folder is repaired.";
  }
  if (osPlatform === "linux" && isRunningInWSL()) {
    const gpuName = getGpuInfo().name;
    const lowerGpu = gpuName.toLowerCase();
    if (lowerGpu.includes("intel") || lowerGpu.includes("arc")) {
      return `Vulkan GPU is not available in WSL2 for Intel ${gpuName}. WSL2's GPU paravirtualization only exposes a DirectX interface — Intel Arc Vulkan requires running natively on Windows.`;
    }
    return "Vulkan GPU is not available in WSL2. WSL2's GPU paravirtualization does not support hardware Vulkan for this GPU. Run natively on Windows or Linux for GPU acceleration.";
  }
  return "Installed, but this binary did not register a Vulkan backend on this machine.";
}

let cachedCoreMLPythonPath = null;
let cachedCoreMLAvailable = null;

function getCoreMLPythonPath() {
  if (cachedCoreMLAvailable !== null) {
    return cachedCoreMLPythonPath;
  }

  if (osPlatform !== "darwin") {
    cachedCoreMLAvailable = false;
    cachedCoreMLPythonPath = null;
    return null;
  }

  // 1. Check environment variable COREML_PYTHON
  if (process.env.COREML_PYTHON && fs.existsSync(process.env.COREML_PYTHON)) {
    cachedCoreMLPythonPath = process.env.COREML_PYTHON;
    cachedCoreMLAvailable = true;
    return cachedCoreMLPythonPath;
  }

  // 2. Check local/in-project venvs
  const localPaths = [
    path.join(ROOT, "app", "backend", "mac", "coreml_venv", "bin", "python"),
    path.join(ROOT, "app", "backend", "mac", "venv", "bin", "python"),
    path.join(ROOT, "venv", "bin", "python"),
  ];

  for (const p of localPaths) {
    if (fs.existsSync(p)) {
      cachedCoreMLPythonPath = p;
      cachedCoreMLAvailable = true;
      return p;
    }
  }

  // 3. Check dynamically in home directory (as fallback to user's setup)
  const homeDir = os.homedir();
  const homePaths = [
    path.join(homeDir, "workspace", "coreml_conversion", "venv", "bin", "python"),
    path.join(homeDir, "ml-stable-diffusion", "venv", "bin", "python"),
  ];

  for (const p of homePaths) {
    if (fs.existsSync(p)) {
      cachedCoreMLPythonPath = p;
      cachedCoreMLAvailable = true;
      return p;
    }
  }

  // 4. Fallback: Probe system python3 if it has required imports
  try {
    const probeResult = spawnSync("python3", [
      "-c",
      "import python_coreml_stable_diffusion, diffusers, transformers"
    ], { timeout: 2000 });
    
    if (probeResult.status === 0) {
      // Find absolute path of python3
      const whichResult = spawnSync("which", ["python3"], { encoding: "utf8" });
      const python3Path = whichResult.stdout ? whichResult.stdout.trim() : "python3";
      cachedCoreMLPythonPath = python3Path;
      cachedCoreMLAvailable = true;
      return python3Path;
    }
  } catch (err) {
    // python3 not in path or crashed
  }

  cachedCoreMLAvailable = false;
  cachedCoreMLPythonPath = null;
  return null;
}

function getCoreMLNpuInfo() {
  const isAppleSilicon = osPlatform === "darwin" && os.arch() === "arm64";
  if (!isAppleSilicon) {
    return { supported: false, reason: "Apple Silicon ANE (NPU) is only available on Apple Silicon macOS devices." };
  }

  const pythonPath = getCoreMLPythonPath();
  if (!pythonPath) {
    return {
      supported: true,
      ready: false,
      reason: "CoreML Python environment is not set up. Run scripts/setup/setup-coreml-npu.sh first.",
    };
  }

  return {
    supported: true,
    ready: true,
    python: pythonPath,
  };
}

function getBackendOptions() {
  if (cachedBackendOptions) return cachedBackendOptions;

  const cudaInstalled = (osPlatform === "win32" && fs.existsSync(BACKEND_PATHS.cuda)) ||
                        (osPlatform === "linux" && fs.existsSync(BACKEND_PATHS.linuxCuda));
  const cudaAvailable = cudaInstalled && hasNvidiaGpu() && backendAccepts(
    osPlatform === "win32" ? BACKEND_PATHS.cuda : BACKEND_PATHS.linuxCuda,
    "cuda"
  );
  const vulkanInstalled = (osPlatform === "win32" && fs.existsSync(BACKEND_PATHS.vulkan)) ||
                          (osPlatform === "linux" && fs.existsSync(BACKEND_PATHS.linuxVulkan));
  const vulkanRuntimeAvailable = osPlatform !== "win32" || hasVulkanRuntime();
  const vulkanAvailable = vulkanInstalled && vulkanRuntimeAvailable && backendAccepts(
    osPlatform === "win32" ? BACKEND_PATHS.vulkan : BACKEND_PATHS.linuxVulkan,
    "vulkan"
  );
  const rocmInstalled = osPlatform === "linux" && fs.existsSync(BACKEND_PATHS.linuxRocm);
  const rocmAvailable = rocmInstalled && hasAmdGpu() && backendAccepts(BACKEND_PATHS.linuxRocm, "rocm");
  const cpuInstalled = (osPlatform === "linux" && fs.existsSync(BACKEND_PATHS.linuxCpu)) ||
                        (osPlatform === "win32" && fs.existsSync(BACKEND_PATHS.cpu));
  const metalInstalled = osPlatform === "darwin" && fs.existsSync(BACKEND_PATHS.mac);
  const metalAvailable = metalInstalled;
  const coremlNpu = getCoreMLNpuInfo();
  const openvinoNpu = getOpenVinoNpuInfo();
  const openvinoModels = getOpenVinoModelInfo();
  const openvinoNpuAvailable = openvinoNpu.supported && openvinoModels.some((model) => model.installed);

  const options = [];
  if (cpuInstalled) options.push({ id: "cpu", label: "CPU", available: true });
  if (metalAvailable) options.push({ id: "metal", label: "Metal GPU", available: true });
  if (coremlNpu.supported && coremlNpu.ready) options.push({ id: "apple-npu", label: "Apple Neural Engine (NPU)", available: true });
  if (vulkanAvailable) options.push({ id: "vulkan", label: "Vulkan GPU", available: true });
  if (rocmAvailable) options.push({ id: "rocm", label: "ROCm GPU (AMD)", available: true });
  if (cudaAvailable) options.push({ id: "cuda", label: "CUDA GPU", available: true });
  if (openvinoNpuAvailable) options.push({ id: "openvino-npu", label: "NPU (OpenVINO)", available: true });

  const unavailable = [];
  if (vulkanInstalled && !vulkanAvailable) {
    unavailable.push({ id: "vulkan", label: "Vulkan GPU", reason: getVulkanUnavailableReason() });
  }
  if (cudaInstalled && !cudaAvailable) {
    unavailable.push({ id: "cuda", label: "CUDA GPU", reason: "Installed, but CUDA backend validation failed." });
  }
  if (rocmInstalled && !rocmAvailable) {
    unavailable.push({ id: "rocm", label: "ROCm GPU (AMD)", reason: "Installed, but ROCm backend validation failed." });
  }
  if (metalInstalled && !metalAvailable) {
    unavailable.push({ id: "metal", label: "Metal GPU", reason: "Installed, but Metal backend validation failed." });
  }
  if (coremlNpu.supported && !coremlNpu.ready) {
    unavailable.push({ id: "apple-npu", label: "Apple Neural Engine (NPU)", reason: coremlNpu.reason });
  }
  if (!cpuInstalled && (osPlatform === "win32" || osPlatform === "linux")) {
    unavailable.push({
      id: "cpu",
      label: "CPU",
      reason: osPlatform === "win32"
        ? "Windows CPU backend is not installed. Run scripts/setup/setup.ps1 to install app/backend/win/cpu."
        : "Linux CPU backend is not installed. Run setup again to install app/backend/linux/cpu.",
    });
  }
  if (openvinoNpu.supported && !openvinoNpuAvailable) {
    unavailable.push({ id: "openvino-npu", label: "NPU (OpenVINO)", reason: "Runtime is ready, but no OpenVINO NPU model is downloaded." });
  } else if (!openvinoNpu.supported && hasNpuHardware() && (osPlatform === "win32" || osPlatform === "linux")) {
    unavailable.push({ id: "openvino-npu", label: "NPU (OpenVINO)", reason: openvinoNpu.reason });
  }

  let defaultBackend = "cpu";
  if (coremlNpu.supported && coremlNpu.ready) {
    defaultBackend = "apple-npu";
  } else if (metalAvailable) {
    defaultBackend = "metal";
  } else if (cudaAvailable) {
    const gpuName = String(getGpuInfo().name).toLowerCase();
    const isGtxCard = gpuName.includes("gtx");
    if (isGtxCard && vulkanAvailable) {
      defaultBackend = "vulkan"; // Default to Vulkan for GTX cards because of lack of Tensor Cores
    } else {
      defaultBackend = "cuda";
    }
  } else if (rocmAvailable) {
    defaultBackend = "rocm";
  } else if (vulkanAvailable) {
    defaultBackend = "vulkan";
  }

  cachedBackendOptions = {
    options,
    unavailable,
    cudaAvailable,
    vulkanAvailable,
    rocmAvailable,
    metalAvailable,
    openvinoNpuAvailable,
    openvinoNpu,
    openvinoModels,
    coremlNpu,
    defaultBackendType: defaultBackend,
  };
  return cachedBackendOptions;
}

function backendAccepts(binaryPath, backendName) {
  if (!binaryPath || !fs.existsSync(binaryPath)) return false;
  try {
    const cliBackendName = backendName;
    let probeArgs = [
      "--backend", cliBackendName,
      "--params-backend", cliBackendName,
      "--model", path.join(MODELS, "__backend_probe_missing__.safetensors"),
      "--listen-port", "18082",
    ];
    if (cliBackendName === "metal") {
      probeArgs = [
        "--model", path.join(MODELS, "__backend_probe_missing__.safetensors"),
        "--listen-port", "18082",
      ];
    }
    const spawnEnv = { ...process.env };
    if (osPlatform === "linux") {
      const dir = path.dirname(binaryPath);
      const existing = spawnEnv.LD_LIBRARY_PATH || "";
      spawnEnv.LD_LIBRARY_PATH = dir + (existing ? ":" + existing : "");
    } else if (osPlatform === "darwin") {
      const dir = path.dirname(binaryPath);
      const existing = spawnEnv.DYLD_LIBRARY_PATH || "";
      spawnEnv.DYLD_LIBRARY_PATH = dir + (existing ? ":" + existing : "");
    }
    let result = spawnSync(binaryPath, probeArgs, { env: spawnEnv, encoding: "utf8", timeout: 5000 });
    let output = `${result.stdout || ""}\n${result.stderr || ""}`;

    let supportsFlags = true;
    // Some binaries do not support --backend. If we see "unknown argument",
    // retry without backend flags so we can still verify the binary launches.
    if (output.includes("unknown argument") && output.includes("--backend")) {
      supportsFlags = false;
      const fallbackArgs = [
        "--model", path.join(MODELS, "__backend_probe_missing__.safetensors"),
        "--listen-port", "18082",
      ];
      result = spawnSync(binaryPath, fallbackArgs, { env: spawnEnv, encoding: "utf8", timeout: 5000 });
      output = `${result.stdout || ""}\n${result.stderr || ""}`;
    }

    const lower = output.toLowerCase();
    if (lower.includes("backend config failed") || output.includes(`backend '${backendName}' was not found`) || output.includes(`backend '${cliBackendName}' was not found`)) {
      return false;
    }
    // Reject binaries that fail at the dynamic linker / glibc level.
    if (lower.includes("glibc") || lower.includes("libc.so") || lower.includes("libstdc++") || lower.includes("cannot open shared object")) {
      return false;
    }
    // A healthy binary prints project-specific log lines when it tries to load the model.
    const isOk = lower.includes("stable-diffusion.cpp") || lower.includes("loading model");
    if (isOk) {
      backendSupportsFlags[binaryPath] = supportsFlags;
    }
    return isOk;
  } catch (_) {
    return false;
  }
}

function selectBackendPath(useGpu, backendType = "auto", modelPath = "") {
  const resolvedType = resolveBackendType(useGpu, backendType, modelPath);
  if (osPlatform === "win32") {
    if (resolvedType === "cuda" && fs.existsSync(BACKEND_PATHS.cuda)) return BACKEND_PATHS.cuda;
    if (resolvedType === "cpu" && fs.existsSync(BACKEND_PATHS.cpu)) return BACKEND_PATHS.cpu;
    if (resolvedType === "vulkan" && fs.existsSync(BACKEND_PATHS.vulkan)) return BACKEND_PATHS.vulkan;
    if (fs.existsSync(BACKEND_PATHS.cuda)) return BACKEND_PATHS.cuda;
    if (fs.existsSync(BACKEND_PATHS.cpu)) return BACKEND_PATHS.cpu;
    if (fs.existsSync(BACKEND_PATHS.vulkan)) return BACKEND_PATHS.vulkan;
    return BACKEND_PATH;
  }
  if (osPlatform === "linux") {
    let finalType = resolvedType;
    if (finalType === "cuda") {
      if (fs.existsSync(BACKEND_PATHS.linuxCuda)) {
        return BACKEND_PATHS.linuxCuda;
      }
      finalType = "vulkan";
    }
    if (finalType === "rocm" && fs.existsSync(BACKEND_PATHS.linuxRocm)) return BACKEND_PATHS.linuxRocm;
    if (resolvedType === "vulkan" && fs.existsSync(BACKEND_PATHS.linuxVulkan)) return BACKEND_PATHS.linuxVulkan;
    if (resolvedType === "cpu" && fs.existsSync(BACKEND_PATHS.linuxCpu)) return BACKEND_PATHS.linuxCpu;
    if (fs.existsSync(BACKEND_PATHS.linuxVulkan)) return BACKEND_PATHS.linuxVulkan;
    if (fs.existsSync(BACKEND_PATHS.linuxCpu)) return BACKEND_PATHS.linuxCpu;
    return BACKEND_PATH;
  }
  if (osPlatform === "darwin") {
    if (resolvedType === "apple-npu") return getCoreMLPythonPath();
    if (fs.existsSync(BACKEND_PATHS.mac)) return BACKEND_PATHS.mac;
    return BACKEND_PATH;
  }
  // generic fallback
  if (fs.existsSync(BACKEND_PATHS.mac)) return BACKEND_PATHS.mac;
  return BACKEND_PATH;
}

function resolveBackendType(useGpu, backendType = "auto", modelPath = "") {
  const options = getBackendOptions();
  let requestedType = useGpu === false ? "cpu" : backendType === "auto" ? options.defaultBackendType : backendType;

  if (modelPath && osPlatform === "darwin") {
    const lower = modelPath.toLowerCase();
    const isDir = fs.existsSync(modelPath) && fs.statSync(modelPath).isDirectory();
    if (lower.endsWith(".safetensors") || lower.endsWith(".gguf")) {
      if (requestedType === "apple-npu") requestedType = "metal";
    } else if (lower.endsWith(".coreml") || lower.endsWith(".mlpackage") || lower.endsWith(".mlmodelc") || isDir) {
      if (requestedType === "metal") requestedType = "apple-npu";
    }
  }

  const available = new Set(options.options.map(option => option.id));
  return available.has(requestedType) ? requestedType : options.defaultBackendType;
}

function getBackendMode(backendPath, useGpu, backendType = "auto") {
  if (useGpu === false || backendType === "cpu") return "CPU";
  const name = path.basename(backendPath || "").toLowerCase();
  if (name.includes("cuda")) return "CUDA GPU";
  if (name.includes("rocm")) return "ROCm GPU";
  if (name.includes("vulkan")) return "Vulkan GPU";
  if (backendType === "apple-npu") return "Apple NPU";
  if (osPlatform === "darwin" || backendType === "metal") return "Metal GPU";
  return "GPU";
}

function stripAnsi(value) {
  return String(value || "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\[[A-Z]/g, "");
}

function markBackendReady() {
  if (backendReady) return;
  backendReady = true;
  // A model that just became ready is not "idle since never".
  noteEngineUsed("image");
  // Ready means resident: the in-flight mark becomes a real one, so a later
  // text load is refused on the truth rather than on a guess.
  if (!(Number(imageModelResidentBytes) > 0)) {
    imageModelResidentBytes = estimateImageModelBytes(
      path.isAbsolute(String(currentSettings.model || ""))
        ? String(currentSettings.model)
        : path.join(MODELS, String(currentSettings.model || ""))
    );
  }
  imageModelLoadingBytes = 0;
  backendLoadState = {
    ...backendLoadState,
    active: false,
    phase: "Model ready",
    progress: 100,
  };
  console.log("  [backend] READY on port", PORT_BACKEND);

  // Force a single VRAM poll after the model settles in memory
  setTimeout(() => pollNvidiaVram(true), 1500);
}

/**
 * Does *our* image backend answer on the backend port?
 *
 * This is the check that has to tell our backend apart from whatever else might
 * be holding the port. Two versions of it have now been wrong in opposite ways,
 * so the constraint is written down here:
 *
 *   — It used to accept any status below 500 from /v1/models. Plenty of things
 *     answer that, so a stray file server on 8080 counted as "backend ready",
 *     and the user got that stranger's HTTP 405 when they pressed Generate.
 *
 *   — It then asked for /sdapi/v1/progress, which this backend does not have.
 *     Verified against the pinned tag (leejet/stable-diffusion.cpp
 *     master-721-8caa3f9, examples/server/routes_sdapi.cpp): its GET routes are
 *     /, /v1/models, /sdapi/v1/{loras,upscalers,latent-upscale-modes,samplers,
 *     schedulers,sd-models,options} and /sdcpp/v1/capabilities. Probing a route
 *     that does not exist means never ready — and startBackendReadyPoll waits on
 *     this same probe, so the model would load and the app would never notice.
 *
 * The first candidate is exact and cheap. The second answers "is an sdapi backend
 * listening at all", so an upstream re-tag that renames one route cannot stall a
 * model load behind a 404 we invented.
 */
const BACKEND_READY_ROUTES = [
  "/sdapi/v1/options",     // present in master-685 and master-721; GET; 200
  "/sdapi/v1/sd-models",   // same, and it is the route whose body we parse elsewhere
  "/sdcpp/v1/capabilities",
];

function backendRouteAnswers(routePath, timeoutMs = 1000) {
  return new Promise(resolve => {
    const req = http.get(`http://127.0.0.1:${PORT_BACKEND}${routePath}`, res => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

async function pingBackendReady() {
  for (const routePath of BACKEND_READY_ROUTES) {
    if (await backendRouteAnswers(routePath)) return true;
  }
  return false;
}

function requestJson(url, payload = null, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const data = payload ? Buffer.from(JSON.stringify(payload), "utf8") : null;
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: data ? "POST" : "GET",
      headers: data ? {
        "Content-Type": "application/json",
        "Content-Length": data.length,
      } : {},
      timeout: timeoutMs,
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          const jsonBody = JSON.parse(body || "{}");
          if (res.statusCode < 200 || res.statusCode >= 300 || jsonBody.ok === false) {
            reject(new Error(jsonBody.error || `HTTP ${res.statusCode}`));
            return;
          }
          resolve(jsonBody);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Request timed out")));
    if (data) req.write(data);
    req.end();
  });
}

function proxyImageBackendRequest(req, res) {
  // When this app is not the one running a backend, the port may still be held
  // by something else — a file server, a Python http.server, another tool. Blind
  // forwarding hands that stranger our request and returns whatever it says,
  // which is how "Generation failed (HTTP 405)" reached the user with no mention
  // of a backend. A managed backend is trusted; otherwise the route itself has
  // to answer before the request is worth sending.
  const managed = backendProc !== null || openvinoProc !== null;
  if (!managed) {
    pingBackendReady().then((serving) => {
      if (serving) {
        forwardToImageBackend(req, res);
        return;
      }
      json(res, 503, {
        ok: false,
        error:
          `No image backend is running on port ${PORT_BACKEND}. ` +
          "Start it from Model Manager, then generate again.",
        luke: { backendPort: PORT_BACKEND, backendRunning: false },
      });
    });
    return;
  }
  forwardToImageBackend(req, res);
}

function forwardToImageBackend(req, res) {
  const headers = { ...req.headers };
  delete headers.host;
  headers.host = `127.0.0.1:${PORT_BACKEND}`;

  const proxyReq = http.request({
    hostname: "127.0.0.1",
    port: PORT_BACKEND,
    path: req.url,
    method: req.method,
    headers,
    timeout: 300000,
  }, (proxyRes) => {
    res.writeHead(proxyRes.statusCode || 502, {
      ...proxyRes.headers,
      "Access-Control-Allow-Origin": "*",
    });
    proxyRes.pipe(res);
  });

  proxyReq.on("error", (err) => {
    json(res, 502, { ok: false, error: `Image backend is not reachable: ${err.message}` });
  });
  proxyReq.on("timeout", () => {
    proxyReq.destroy(new Error("Image backend request timed out"));
  });

  req.pipe(proxyReq);
}

// ── The AI Library feed ──────────────────────────────────────────────────────
//
// The library used to be a hand-written array per category, which is stale the
// day it is written. These endpoints let the running app ask Hugging Face what
// exists now. The mapping rules — which files this app can actually load — live in
// app/frontend/src/lib/model-library-feed.mjs, so the UI and this cache agree.
//
// Network access happens here rather than in the browser for two reasons: the app
// already has a Hugging Face code path with token support and error messages, and
// a browser fetch would be blocked by CORS for most repos.
const LIBRARY_FEED_TTL_MS = 6 * 60 * 60 * 1000;
const libraryFeedCache = new Map();

function libraryFeedCategoryConfig(category) {
  const configs = {
    // No `&filter=diffusers`: that selects multi-file pipeline repos, which is
    // precisely the layout this app cannot load. Single-file checkpoints are what
    // the mapping in model-library-feed.mjs keeps.
    image: { pipelineTag: "text-to-image", search: "text-to-image", extra: "" },
    text: { pipelineTag: "text-generation", search: "gguf", extra: "" },
    speech: { pipelineTag: "automatic-speech-recognition", search: "whisper ggml", extra: "" },
    tts: { pipelineTag: "text-to-speech", search: "kokoro onnx", extra: "" },
  };
  return configs[String(category || "").toLowerCase()] || null;
}

async function fetchLibraryFeed(category) {
  const config = libraryFeedCategoryConfig(category);
  if (!config) return [];
  const cached = libraryFeedCache.get(category);
  if (cached && Date.now() - cached.at < LIBRARY_FEED_TTL_MS) return cached.records;

  // Most-downloaded first: a model nobody uses is not a recommendation. `limit` is
  // generous because entries that cannot be loaded are filtered out downstream.
  const listUrl =
    `https://huggingface.co/api/models?pipeline_tag=${encodeURIComponent(config.pipelineTag)}` +
    `&search=${encodeURIComponent(config.search)}&sort=downloads&direction=-1&limit=40${config.extra}`;
  const list = await requestHttpsJson(listUrl, 20000);
  const repos = Array.isArray(list) ? list : [];

  // The list endpoint does not say which files a repo contains; the tree call does.
  // Fetched for a handful of repos only, so opening the library is not 40 requests.
  const records = [];
  for (const repo of repos.slice(0, 18)) {
    try {
      const tree = await requestHttpsJson(
        `https://huggingface.co/api/models/${repo.id}/tree/main?recursive=true`,
        15000
      );
      if (Array.isArray(tree)) {
        records.push({ ...repo, files: tree.map((node) => ({ path: node.path, size: node.size })) });
      }
    } catch (_) {
      // One unreadable repo must not empty the whole category.
    }
  }

  libraryFeedCache.set(category, { at: Date.now(), records });
  return records;
}

function requestHttpsJson(url, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        "Accept": "application/json",
        "User-Agent": "Uncensored-AI-Studio/1.0",
      },
      timeout: timeoutMs,
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body || "null");
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(parsed?.error || `Hugging Face returned HTTP ${res.statusCode}`));
            return;
          }
          resolve(parsed);
        } catch (err) {
          reject(new Error(`Hugging Face returned invalid JSON: ${err.message}`));
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Hugging Face request timed out")));
  });
}

function getModelParameterBillions(value) {
  const text = String(value || "");
  const matches = [...text.matchAll(/(?:^|[-_/ ])(\d+(?:\.\d+)?)\s*b(?:[-_/ ]|$)/gi)];
  if (matches.length === 0) return null;
  return Math.min(...matches.map((match) => Number(match[1])).filter(Number.isFinite));
}

function selectGgufFile(siblings = [], tier = "low") {
  const files = siblings
    .map((item) => typeof item === "string" ? item : item?.rfilename)
    .filter((name) => name && /\.gguf$/i.test(name))
    .filter((name) => !/(?:^|\/)(?:mmproj|mtp)(?:[-_/]|$)|-\d{5}-of-\d{5}\.gguf$/i.test(name));
  const preferences = tier === "high"
    ? [/q6_k\.gguf$/i, /q5_k_m\.gguf$/i, /q4_k_m\.gguf$/i, /q8_0\.gguf$/i]
    : [/q4_k_m\.gguf$/i, /q4_k_s\.gguf$/i, /q4_0\.gguf$/i, /q3_k_m\.gguf$/i, /iq4_xs\.gguf$/i];
  for (const pattern of preferences) {
    const match = files.find((name) => pattern.test(name));
    if (match) return match;
  }
  return files[0] || "";
}

function selectMmprojFile(siblings = [], modelFilename = "") {
  const files = siblings
    .map((item) => typeof item === "string" ? item : item?.rfilename)
    .filter((name) => name && /\.gguf$/i.test(name))
    .filter((name) => /(?:^|[-_/])mmproj(?:[-_.\/]|$)|mmproj/i.test(name));
  if (files.length === 0) return "";

  const modelBase = path.basename(modelFilename).toLowerCase();
  const modelStem = modelBase.replace(/\.gguf$/i, "").replace(/\.(q\d(?:_k_[ms])?|iq\d_[a-z0-9]+|bf16|f16|f32)$/i, "");
  const scored = files.map((name) => {
    const lower = name.toLowerCase();
    let score = 0;
    if (/bf16/i.test(lower)) score += 6;
    if (/f16/i.test(lower)) score += 5;
    if (/mmproj-model-f16/i.test(lower)) score += 4;
    if (modelStem && lower.includes(modelStem)) score += 10;
    return { name, score };
  });
  scored.sort((a, b) => b.score - a.score || a.name.length - b.name.length);
  return scored[0]?.name || "";
}

function parseHuggingFaceResolveUrl(fileUrl) {
  try {
    const parsed = new URL(fileUrl);
    if (!/^(?:www\.)?huggingface\.co$/i.test(parsed.hostname)) return null;
    const parts = parsed.pathname.split("/").filter(Boolean);
    const resolveIndex = parts.findIndex((part) => part === "resolve" || part === "blob");
    if (resolveIndex < 2 || resolveIndex + 2 >= parts.length) return null;
    const repoId = `${decodeURIComponent(parts[0])}/${decodeURIComponent(parts[1])}`;
    const revision = decodeURIComponent(parts[resolveIndex + 1] || "main");
    const repositoryFilename = parts.slice(resolveIndex + 2).map(decodeURIComponent).join("/");
    return { repoId, revision, repositoryFilename };
  } catch (_) {
    return null;
  }
}

async function resolveHuggingFaceProjector(fileUrl, localModelFilename = "") {
  const parsed = parseHuggingFaceResolveUrl(fileUrl);
  if (!parsed) return null;

  const cacheKey = `${parsed.repoId}|${parsed.revision}|${parsed.repositoryFilename}`;
  const cached = hfProjectorCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < HF_MODEL_CACHE_TTL_MS) return cached.projector;

  try {
    const treeUrl = `https://huggingface.co/api/models/${parsed.repoId}/tree/${encodeURIComponent(parsed.revision)}?recursive=true`;
    const tree = await requestHttpsJson(treeUrl);
    const projectorRepositoryFilename = selectMmprojFile(tree, parsed.repositoryFilename || localModelFilename);
    const projector = projectorRepositoryFilename
      ? {
          url: `https://huggingface.co/${parsed.repoId}/resolve/${encodeURIComponent(parsed.revision)}/${projectorRepositoryFilename.split("/").map(encodeURIComponent).join("/")}`,
          filename: `${parsed.repoId.replace(/\//g, "--")}--${path.basename(projectorRepositoryFilename)}`,
          repositoryFilename: projectorRepositoryFilename,
        }
      : null;
    hfProjectorCache.set(cacheKey, { createdAt: Date.now(), projector });
    return projector;
  } catch (err) {
    console.warn(`  [download] Could not resolve vision projector for ${parsed.repoId}: ${err.message || err}`);
    hfProjectorCache.set(cacheKey, { createdAt: Date.now(), projector: null });
    return null;
  }
}

function classifyHuggingFaceModel(model, filename) {
  const searchable = `${model.id || ""} ${filename || ""} ${(model.tags || []).join(" ")}`.toLowerCase();
  const parameters = getModelParameterBillions(searchable);
  return {
    potato: parameters !== null && parameters <= 3,
    vision: /(?:vision|llava|multimodal|(?:^|[-_/ ])vl(?:[-_/ ]|$)|moondream)/i.test(searchable),
    uncensored: /uncensored|abliterated|heretic/i.test(searchable),
    parameters,
  };
}

function getTextModelFit(sizeBytes, specs = getHardwareSpecs()) {
  if (!sizeBytes) {
    return { recommended: false, mode: "unknown", label: "", reason: "File size is unavailable, so compatibility cannot be estimated." };
  }

  const ramBytes = Math.max(0, Number(specs.ram_total_gb) || 0) * (1024 ** 3);
  const vramBytes = Math.max(0, Number(specs.gpu_vram_gb) || 0) * (1024 ** 3);
  const isAppleSilicon = osPlatform === "darwin" && /apple/i.test(String(specs.cpu_name || ""));
  const systemReserve = Math.max(4 * (1024 ** 3), ramBytes * 0.3);
  const usableRam = Math.max(0, ramBytes - systemReserve);
  const runtimeNeed = (sizeBytes * 1.25) + (1.5 * (1024 ** 3));
  const fastGpuFit = vramBytes >= runtimeNeed;
  const cpuOrOffloadFit = usableRam >= runtimeNeed;
  const unifiedMemoryFit = isAppleSilicon && usableRam >= runtimeNeed;
  const hybridFit = !fastGpuFit && vramBytes > 0 && cpuOrOffloadFit;
  const recommended = fastGpuFit || cpuOrOffloadFit || unifiedMemoryFit;

  if (recommended) {
    const mode = fastGpuFit
      ? "GPU memory"
      : isAppleSilicon
        ? "unified memory"
        : hybridFit
          ? "combined GPU and system memory"
          : "system RAM";
    return {
      recommended: true,
      mode: fastGpuFit ? "gpu" : isAppleSilicon ? "unified" : hybridFit ? "hybrid" : "ram",
      label: fastGpuFit ? "GPU Fit" : isAppleSilicon ? "Fits Unified Memory" : hybridFit ? "GPU + RAM Fit" : "Fits in RAM",
      reason: `${formatBytes(sizeBytes)} weights fit the estimated ${mode} budget with runtime headroom.`,
    };
  }

  return {
    recommended: false,
    mode: "too-large",
    label: "",
    reason: `${formatBytes(sizeBytes)} weights need about ${formatBytes(runtimeNeed)} including runtime headroom; this computer has about ${formatBytes(usableRam)} usable RAM and ${formatBytes(vramBytes)} VRAM.`,
  };
}

async function addHuggingFaceFileSize(model) {
  try {
    const detail = await requestHttpsJson(`https://huggingface.co/api/models/${model.id}?blobs=true`);
    const file = (detail.siblings || []).find((item) => item?.rfilename === model.repositoryFilename);
    const sizeBytes = Number(file?.size || file?.lfs?.size || 0);
    const fit = getTextModelFit(sizeBytes);
    return {
      ...model,
      sizeBytes,
      size: sizeBytes > 0 ? formatBytes(sizeBytes) : "Unknown",
      approxSize: sizeBytes > 0 ? formatBytes(sizeBytes) : model.approxSize,
      recommendedFit: fit.recommended,
      fitMode: fit.mode,
      fitLabel: fit.label,
      fitReason: fit.reason,
    };
  } catch (_) {
    return {
      ...model,
      sizeBytes: 0,
      size: "Unknown",
      recommendedFit: false,
      fitMode: "unknown",
      fitLabel: "",
      fitReason: "File size is unavailable, so compatibility cannot be estimated.",
    };
  }
}

async function searchHuggingFaceModels(query, filters) {
  const specs = getHardwareSpecs();
  const tier = specs.gpu_vram_gb >= 10 || specs.ram_total_gb >= 32
    ? "high"
    : specs.gpu_vram_gb >= 5 || specs.ram_total_gb >= 16 ? "mid" : "low";
  const defaultSearch = tier === "low" ? "1B instruct" : tier === "mid" ? "7B instruct" : "8B instruct";
  let searchTerms = "";
  if (query.trim()) {
    searchTerms = [
      query.trim(),
      filters.includes("vision") ? "vision" : "",
      filters.includes("uncensored") ? "uncensored" : "",
    ].filter(Boolean).join(" ");
  } else {
    if (filters.includes("vision") && filters.includes("uncensored")) {
      searchTerms = "vision uncensored gguf";
    } else if (filters.includes("vision")) {
      searchTerms = "vision gguf";
    } else if (filters.includes("uncensored")) {
      searchTerms = "uncensored gguf";
    } else {
      searchTerms = defaultSearch;
    }
  }
  const cacheKey = `${tier}|${searchTerms}|${filters.sort().join(",")}`;
  const cached = hfModelCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < HF_MODEL_CACHE_TTL_MS) return cached.models;

  const params = new URLSearchParams({
    filter: "gguf",
    search: searchTerms,
    sort: "downloads",
    direction: "-1",
    limit: "50",
    full: "true",
  });
  const results = await requestHttpsJson(`https://huggingface.co/api/models?${params.toString()}`);
  const models = [];

  for (const model of Array.isArray(results) ? results : []) {
    if (model.private || model.gated || model.disabled) continue;
    const filename = selectGgufFile(model.siblings, tier);
    if (!filename) continue;
    const projectorFilename = selectMmprojFile(model.siblings, filename);
    const traits = classifyHuggingFaceModel(model, filename);
    if (filters.includes("vision") && !traits.vision) continue;
    if (filters.includes("uncensored") && !traits.uncensored) continue;

    const isLikelyChatModel = /instruct|chat|assistant|coder|uncensored|abliterated|vision|llava|\bvl\b/i.test(`${model.id} ${filename}`);
    if (!query.trim() && !isLikelyChatModel) continue;
    const normalizedQuery = query.trim().toLowerCase().replace(/[-_/]+/g, " ").replace(/\s+/g, " ");
    const normalizedModelName = `${model.id} ${filename}`.toLowerCase().replace(/[-_/]+/g, " ").replace(/\s+/g, " ");
    const queryWords = normalizedQuery.split(" ").filter(Boolean);
    const exactPhraseMatch = normalizedQuery && normalizedModelName.includes(normalizedQuery);
    const matchedQueryWords = queryWords.filter((word) => normalizedModelName.includes(word)).length;
    const score = Number(model.downloads || 0)
      + (traits.parameters && traits.parameters <= 3 && tier === "low" ? 10000000 : 0)
      + (traits.parameters && tier === "mid" && traits.parameters >= 4 && traits.parameters <= 9 ? 10000000 : 0)
      + (traits.parameters && tier === "high" && traits.parameters >= 7 && traits.parameters <= 14 ? 10000000 : 0)
      + (exactPhraseMatch ? 100000000 : 0)
      + (matchedQueryWords * 5000000);
    models.push({
      id: model.id,
      name: String(model.id || "").split("/").pop().replace(/[-_]+/g, " "),
      filename: `${model.id.replace(/\//g, "--")}--${path.basename(filename)}`,
      repositoryFilename: filename,
      format: "GGUF",
      approxSize: traits.parameters ? `~${traits.parameters}B parameters` : "Size shown before download",
      resolution: "N/A",
      notes: `Community GGUF from ${String(model.id || "").split("/")[0]}. ${Number(model.downloads || 0).toLocaleString()} Hugging Face downloads.`,
      url: `https://huggingface.co/${model.id}/resolve/main/${filename.split("/").map(encodeURIComponent).join("/")}`,
      projectorUrl: projectorFilename ? `https://huggingface.co/${model.id}/resolve/main/${projectorFilename.split("/").map(encodeURIComponent).join("/")}` : "",
      projectorFilename: projectorFilename ? `${model.id.replace(/\//g, "--")}--${path.basename(projectorFilename)}` : "",
      pageUrl: `https://huggingface.co/${model.id}`,
      downloads: Number(model.downloads || 0),
      likes: Number(model.likes || 0),
      tags: Object.entries(traits).filter(([key, value]) => key !== "parameters" && value).map(([key]) => key),
      score,
    });
  }

  const ranked = models.sort((a, b) => b.score - a.score);
  hfModelCache.set(cacheKey, { createdAt: Date.now(), models: ranked });
  return ranked;
}

async function killOpenVinoWorker() {
  if (!openvinoProc) {
    openvinoReady = false;
    return;
  }
  console.log("  [openvino-npu] Stopping worker...");
  try { openvinoProc.kill("SIGTERM"); } catch (_) {}
  await new Promise((resolve) => setTimeout(resolve, 800));
  try { openvinoProc.kill("SIGKILL"); } catch (_) {}
  openvinoProc = null;
  openvinoReady = false;
}

function getOpenVinoResolution(settings = {}) {
  const width = Number(settings.width) || 512;
  const height = Number(settings.height) || 512;
  const supported = (width === 512 && height === 512) || (width === 1024 && height === 1024);
  if (!supported) {
    throw new Error("OpenVINO NPU supports 512x512 generation or 1024x1024 HD upscale.");
  }
  return { width, height };
}

async function startOpenVinoWorker(settings = {}) {
  const npuInfo = getOpenVinoNpuInfo();
  if (!npuInfo.supported) throw new Error(npuInfo.reason || "OpenVINO NPU is not available.");
  const requestedModel = settings.model ? findOpenVinoModel(settings.model) : null;
  if (settings.model && !requestedModel) {
    throw new Error("OpenVINO NPU requires a downloaded OpenVINO model. Standard .safetensors/.ckpt weights must use Vulkan, CUDA, or CPU.");
  }
  const model = requestedModel || getOpenVinoModelInfo().find((item) => item.installed);
  if (!model || !model.installed) {
    throw new Error("OpenVINO NPU model is not downloaded. Download an OpenVINO NPU model from Model Manager first.");
  }
  const { width, height } = getOpenVinoResolution(settings);
  if (openvinoProc &&
      openvinoReady &&
      openvinoModel === model.id) {
    currentSettings = { ...currentSettings, ...settings, model: model.id, width, height };
    return;
  }

  await killBackend();
  await killOpenVinoWorker();
  openvinoError = null;
  openvinoReady = false;
  openvinoModel = model.id;
  openvinoWidth = 512;
  openvinoHeight = 512;
  openvinoPort = await findAvailableBackendPort();
  PORT_BACKEND = openvinoPort;

  currentSettings = { ...currentSettings, ...settings };
  currentSettings.backendType = "openvino-npu";
  currentSettings.useGpu = true;
  currentSettings.backendMode = "NPU (OpenVINO)";
  currentSettings.backendBinary = "openvino_npu_worker.py";
  currentSettings.backendDevice = npuInfo.npu?.name || "Intel AI Boost";
  currentSettings.model = model.id;
  currentSettings.width = width;
  currentSettings.height = height;

  backendError = null;
  backendLoadState = {
    active: true,
    phase: "Compiling OpenVINO NPU pipeline (512x512)...",
    progress: 5,
    current: 0,
    total: 0,
    speed: "",
    model: model.name,
    backendMode: "NPU (OpenVINO)",
    backendBinary: "openvino_npu_worker.py",
    device: currentSettings.backendDevice,
  };

  const workerPath = path.join(ROOT, "scripts", "workers", "openvino_npu_worker.py");
  const cacheDir = path.join(ROOT, "app", "tools", "openvino-cache", "512x512");
  console.log(`  [openvino-npu] Starting 512x512 worker on port ${openvinoPort}`);
  openvinoProc = spawn(npuInfo.python, [
    workerPath,
    "--model-dir", model.path,
    "--port", String(openvinoPort),
    "--width", "512",
    "--height", "512",
    "--cache-dir", cacheDir,
  ], { stdio: "pipe" });

  let openvinoStdoutBuffer = "";
  openvinoProc.stdout.on("data", (data) => {
    const text = data.toString();
    process.stdout.write("  " + text);
    openvinoStdoutBuffer += text;
    const lines = openvinoStdoutBuffer.split(/\r?\n/);
    openvinoStdoutBuffer = lines.pop() || "";
    for (const line of lines) {
      if (line.includes("READY")) {
        openvinoReady = true;
        backendReady = true;
        backendLoadState = { ...backendLoadState, active: false, phase: "OpenVINO NPU model ready", progress: 100 };
      }
      const progressMatch = line.match(/PROGRESS\s+(\d+)\/(\d+)\s+(.+)$/);
      if (progressMatch) {
        generationState.active = true;
        generationState.step = Number(progressMatch[1]);
        generationState.steps = Number(progressMatch[2]);
        generationState.speed = progressMatch[3].trim();
        generationState.decoding = false;
      } else if (line.includes("DECODING") && generationState.active) {
        generationState.step = generationState.steps;
        generationState.decoding = true;
        generationState.speed = "";
      }
    }
  });
  openvinoProc.stderr.on("data", (data) => {
    const text = data.toString();
    process.stderr.write("  " + text);
    const cleanText = stripAnsi(text).trim();
    if (cleanText && (cleanText.includes("ERROR") || cleanText.includes("Traceback") || cleanText.includes("Exception"))) {
      openvinoError = cleanText;
      backendError = openvinoError;
    }
  });
  openvinoProc.on("exit", (code) => {
    console.log("  [openvino-npu] worker exited with code", code);
    openvinoProc = null;
    openvinoReady = false;
    backendReady = false;
    if (code !== 0 && code !== null && !backendError) backendError = `OpenVINO NPU worker exited with code ${code}`;
    backendLoadState.active = false;
  });

  const startedAt = Date.now();
  while (Date.now() - startedAt < 360000) {
    if (openvinoReady) return;
    if (backendError) throw new Error(backendError);
    if (!openvinoProc) throw new Error("OpenVINO NPU worker exited during startup.");
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    backendLoadState.progress = Math.min(95, 5 + Math.round(elapsed / 2));
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  await killOpenVinoWorker();
  throw new Error("OpenVINO NPU 512x512 compile timed out after 6 minutes.");
}

async function generateWithOpenVino(body) {
  if (!openvinoReady || !openvinoPort) throw serviceUnavailable("OpenVINO NPU worker is not ready. Load an OpenVINO NPU model first.");
  const steps = Math.max(1, Math.min(8, Number(body.steps) || 4));
  generationState = { active: true, step: 0, steps, speed: "", decoding: false };
  try {
    const result = await requestJson(`http://127.0.0.1:${openvinoPort}/generate`, {
      prompt: body.prompt,
      negative_prompt: body.negative_prompt || "",
      width: Number(body.width) || currentSettings.width || 512,
      height: Number(body.height) || currentSettings.height || 512,
      steps,
      cfg_scale: Number(body.cfg_scale) || 1.0,
      seed: body.seed,
    }, 300000);
    resetGenerationState();
    return result;
  } catch (err) {
    resetGenerationState();
    throw err;
  }
}

function startBackendReadyPoll() {
  let attempts = 0;
  const isNpu = currentSettings.backendType === "apple-npu" || currentSettings.backendType === "openvino-npu";
  const maxAttempts = isNpu ? 1200 : 240;
  const interval = setInterval(async () => {
    // An async callback with no catch is an unhandled rejection waiting to
    // happen, and Node ends the process on one. Every other timer in this
    // file guards itself; this was the one that did not.
    try {
      attempts += 1;
      if (!backendProc || backendReady || attempts > maxAttempts) {
        clearInterval(interval);
        return;
      }
      if (await pingBackendReady()) {
        markBackendReady();
        clearInterval(interval);
      }
    } catch (error) {
      clearInterval(interval);
      console.error("  [backend] readiness poll failed:", error?.message || String(error));
    }
  }, 500);
}

function startCoreMLLoadHeartbeat(proc) {
  if (currentSettings.backendType !== "apple-npu") return null;
  const startedAt = Date.now();
  const interval = setInterval(() => {
    if (backendProc !== proc || backendReady || !backendLoadState.active) {
      clearInterval(interval);
      return;
    }
    const elapsedSec = (Date.now() - startedAt) / 1000;
    const targetProgress = Math.min(96, Math.round(8 + 88 * (1 - Math.exp(-elapsedSec / 55))));
    if (targetProgress > (backendLoadState.progress || 0)) {
      backendLoadState = {
        ...backendLoadState,
        active: true,
        phase: backendLoadState.phase || "Loading Core ML model...",
        progress: targetProgress,
      };
    }
  }, 1000);
  return interval;
}

function getDefaultModel() {
  try {
    const files = fs.readdirSync(MODELS).filter(isModelFile);
    return files.length ? path.join(MODELS, files[0]) : null;
  } catch (_) { return null; }
}

function killBackend() {
  return new Promise(resolve => {
    resetGenerationState();
    const proc = backendProc;
    if (!proc) {
      backendUnloadState = { active: false, phase: "", progress: 0 };
      resolve();
      return;
    }
    backendUnloadState = { active: true, phase: "Stopping backend process...", progress: 10 };
    backendReady = false;
    imageModelResidentBytes = 0;
    imageModelLoadingBytes = 0;
    try { proc.kill("SIGTERM"); } catch (_) {}
    backendUnloadState = { active: true, phase: "Waiting for process exit...", progress: 50 };
    setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch (_) {}
      if (backendProc === proc) backendProc = null;
      backendUnloadState = { active: false, phase: "Backend unloaded", progress: 100 };
      resolve();
    }, 2000);
  });
}

/** Says which runtimes are really holding memory, so the log is trustworthy. */
function residentBreakdown() {
  const parts = [];
  if (Number(imageModelResidentBytes) > 0) {
    parts.push(`the image model (${(imageModelResidentBytes / (1024 ** 3)).toFixed(1)} GB)`);
  }
  if ((llmReady || llmProc) && llmSettings.model) {
    parts.push(`the current text model (${(estimateModelBytes(path.join(LLM_MODELS, path.basename(String(llmSettings.model)))) / (1024 ** 3)).toFixed(1)} GB)`);
  }
  if (textModelPoolInstance && textModelPoolInstance.instances.size > 0) {
    parts.push(`${textModelPoolInstance.instances.size} arena model(s)`);
  }
  return parts.length ? parts.join(" + ") : "another runtime";
}

/**
 * Wait for the other heavy model to finish loading before starting this one.
 *
 * The budget refuses a load that cannot fit; it cannot see a load that is still
 * running, because a model that has not answered yet has no size anyone can
 * read. So on an 18 GB Mac SDXL was 14 minutes into its 6.6 GB load and a 9B
 * chat model was started on top of it — 5 GB of swap, and llama.cpp never
 * answered. Two loads at once is the peak; one after the other is normal use.
 *
 * It waits, it does not refuse: `LUKE_MODEL_LOAD_WAIT_MS` (default five
 * minutes) bounds it, and when the budget runs out the load starts anyway with
 * one line saying why. A stuck backend must never wedge the app.
 */
async function waitForOtherModelLoad({ target = "text", waitMs = null } = {}) {
  const envWait = Number.parseInt(process.env.LUKE_MODEL_LOAD_WAIT_MS || "", 10);
  const budget = Number.isFinite(waitMs) ? waitMs : (Number.isFinite(envWait) && envWait >= 0 ? envWait : modelLoadGuard.DEFAULT_WAIT_MS);
  const tag = target === "text" ? "llm" : "backend";
  return modelLoadGuard.waitForOtherLoad({
    target,
    otherLabel: target === "text" ? "the image model" : "the text model",
    waitMs: budget,
    isOtherLoading: () => (target === "text" ? backendLoadState.active === true : Boolean(llmLoadProgress)),
    otherBytes: () => (target === "text" ? Number(imageModelLoadingBytes) : Number(llmModelLoadingBytes)),
    onWait: (plan) => console.log(`  [${tag}] ${plan.reason}`),
    onDone: (plan) => {
      if (plan.timedOut) console.warn(`  [${tag}] ${plan.reason}`);
    },
  });
}

function evaluateContextPlan(modelFilename, isGpu) {
  let modelSizeGb = 4;
  try {
    const modelPath = path.join(LLM_MODELS, modelFilename);
    if (fs.existsSync(modelPath)) {
      const stats = fs.statSync(modelPath);
      modelSizeGb = stats.size / (1024 * 1024 * 1024);
    }
  } catch (_) {}

  const lowerFilename = String(modelFilename || "").toLowerCase();
  const isVisionModel = isVisionModelFilename(lowerFilename);
  let projectorSizeGb = 0;
  if (isVisionModel) {
    try {
      const files = fs.readdirSync(LLM_MODELS);
      const projector = files.find((file) => {
        const lower = file.toLowerCase();
        return lower.endsWith(".gguf") && lower.includes("mmproj");
      });
      if (projector) {
        projectorSizeGb = fs.statSync(path.join(LLM_MODELS, projector)).size / (1024 * 1024 * 1024);
      }
    } catch (_) {}
  }

  // Models that are already resident share the same memory pool, so they have
  // to be subtracted before the context budget is calculated.
  const residentGb = residentHeavyModelBytes() / (1024 * 1024 * 1024);
  const systemRamGb = os.totalmem() / (1024 * 1024 * 1024);
  let vramGb = 0;
  try {
    const gpu = getGpuInfo();
    if (gpu && gpu.vram_gb) {
      vramGb = gpu.vram_gb;
    }
  } catch (_) {}

  // The KV cache cost is learned from llama.cpp itself once the model has run:
  // it prints "KV self size = 604.00 MiB" at start-up, which is exact, while
  // any guess from the file size is either pessimistic or dangerous.
  const kvGbPerToken = readKvProfile(
    path.join(ROOT, "app", "runtime-state"),
    modelFilename,
  );

  // The pool a context has to fit in is the model budget — the same number the
  // memory card prints and the load is refused against: the working set Metal
  // allows (78% of RAM until Metal is measured), minus the reserve the app keeps
  // for itself. Planning against os.totalmem() instead is how a machine ended up
  // reporting "0 GB left" while the context planner had just handed it 16k tokens
  // of KV cache, chosen against memory the app had already promised elsewhere.
  const budget = evaluateModelMemoryBudget({ targetPaths: [], targetType: "context" });
  const poolGb = budget.poolGb > 0 ? budget.poolGb : systemRamGb;

  const plan = planContextSize({
    modelSizeGb,
    projectorSizeGb,
    isVision: isVisionModel,
    isGpu,
    vramGb,
    // The pool is already the working set, so it is not applied a second time.
    systemRamGb: poolGb,
    workingSetGb: 0,
    residentGb,
    kvGbPerToken,
  });

  const residentNote = residentGb > 0
    ? `${residentGb.toFixed(1)} GB is already used by ${residentBreakdown()}`
    : "nothing else is loaded";
  return { plan, residentNote };
}

function chooseAutoContext(modelFilename, isGpu) {
  const { plan, residentNote } = evaluateContextPlan(modelFilename, isGpu);
  console.log(
    `  [llm] Auto-selected context size: ${plan.contextSize} tokens ` +
      `(model budget ${plan.poolGb} GB, ${plan.freeGb} GB free, ${residentNote}, ` +
      `KV cache ${plan.usedLearnedKv ? "measured" : "estimated"} at ${plan.kvGbPer4096} GB per 4096 tokens). ` +
      `That budget is the number the memory card shows; set a context size yourself to override it.`
  );
  return plan.contextSize;
}

function isVisionModelFilename(filename = "") {
  const lower = String(filename || "").toLowerCase();
  return lower.includes("llava") ||
    lower.includes("vision") ||
    lower.includes("qwen2vl") ||
    lower.includes("qwen2-vl") ||
    lower.includes("qwen3.5-4b-vision") ||
    lower.includes("gemma-4") ||
    lower.includes("gemma4") ||
    lower.includes("-e2b-") ||
    lower.includes("e2b-it") ||
    lower.includes("paligemma") ||
    lower.includes("minicpm-v") ||
    lower.includes("internvl") ||
    lower.includes("phi-3-vision") ||
    lower.includes("phi3-vision") ||
    lower.includes("smolvlm") ||
    lower.includes("moondream") ||
    lower === "ggml-model-q4_k.gguf";
}

function buildLlmLoadProfiles(settings = {}, backend = {}) {
  const requestedContext = Number(settings.contextSize);
  const safeContext = requestedContext && requestedContext > 0
    ? Math.max(512, Math.min(LLM_CONTEXT_CEILING, requestedContext))
    : 4096;
  const isCpu = backend.key === "cpu" || backend.mode === "CPU";
  const profiles = [
    { name: "requested", gpuLayers: isCpu ? 0 : undefined },
    {
      name: "safe",
      contextSize: safeContext,
      gpuLayers: isCpu ? 0 : 0,
      flashAttn: false,
      cacheTypeK: "q4_0",
      cacheTypeV: "q4_0",
      batchSize: 256,
      ubatchSize: 256,
      enableThinking: false,
    },
  ];
  return profiles;
}

// One rule for "does this backend run the model on the GPU", used by the load
// and by the context-plan endpoint, so the two can never disagree about which
// mode they planned for.
function backendRunsOnGpu(backend) {
  const mode = String(backend?.mode || "");
  return (
    mode.includes("GPU") ||
    mode.includes("CUDA") ||
    mode.includes("Vulkan") ||
    mode.includes("Metal") ||
    mode.startsWith("Auto")
  );
}

async function startLlm(settings = {}) {
  const filename = path.basename(String(settings.model || ""));
  const modelPath = path.join(LLM_MODELS, filename);
  if (!filename || !pathInside(modelPath, LLM_MODELS) || !fs.existsSync(modelPath)) {
    throw clientError("Select a downloaded GGUF text model first.");
  }
  // Ask the file whether it can load at all before starting anything. The two
  // faults checked here (blocks its metadata promises and does not hold, weights
  // that run past the end of the file) are decided in the header, in
  // milliseconds — far better than spending a load attempt to be told
  // "missing tensor" 0.3 s later, or blaming the backend for a bad download.
  const integrity = checkModelIntegrity(modelPath);
  if (integrity.checked && !integrity.ok) {
    const broken = new Error(`${filename} cannot be loaded: ${integrity.reason}`);
    broken.statusCode = 400;
    broken.integrity = integrity;
    throw broken;
  }
  if (!filename.toLowerCase().endsWith(".gguf")) {
    throw clientError("Text generation requires a .gguf model.");
  }

  // One load at a time: the image model is the slow one, and starting this on
  // top of it is what turns a slow load into a swap storm.
  await waitForOtherModelLoad({ target: "text" });

  const candidates = getLlmBackendCandidates();
  if (candidates.length === 0) {
    throw new Error("llama.cpp is not installed. Run the platform setup script to install the text backend.");
  }
  const persistedSettings = getLlmModelSettings(filename);
  const preferredBackend = String(settings.preferredBackend || persistedSettings.preferredBackend || "").toLowerCase();
  const sortedCandidates = preferredBackend
    ? [...candidates].sort((a, b) => {
        if (a.key === preferredBackend && b.key !== preferredBackend) return -1;
        if (b.key === preferredBackend && a.key !== preferredBackend) return 1;
        return 0;
      })
    : candidates;

  const loadStartedAt = Date.now();
  llmLoadOutlookPrinted = false;
  lastLlmLoadCached = false;
  const failures = [];
  const totalAttempts = sortedCandidates.reduce(
    (sum, candidate) => sum + buildLlmLoadProfiles(settings, candidate).length,
    0,
  );
  beginLlmLoadProgress(filename, totalAttempts);
  try {
  for (const backend of sortedCandidates) {
    for (const profile of buildLlmLoadProfiles(settings, backend)) {
      // A load that has run past the budget is not going to finish. Say what
      // was tried instead of keeping the screen waiting for another backend.
      if (llmLoadProgress && Date.now() > llmLoadProgress.deadline) {
        failures.push({
          backend: backend.mode,
          binary: path.basename(backend.path),
          profile: profile.name,
          error: `not tried — the load budget of ${Math.round(LLM_LOAD_BUDGET_MS / 60000)} minutes was already spent`,
        });
        continue;
      }
      noteLlmLoadAttempt({ backend: backend.mode, binary: path.basename(backend.path), profile: profile.name });
      try {
        await startLlmWithBackend({ ...settings, __loadProfile: profile }, backend);
        llmSettings.backendFallbacks = failures;
        // What it actually cost, next to what was predicted before it started.
        try {
          const stats = fs.statSync(modelPath);
          const elapsedMs = Date.now() - loadStartedAt;
          lastLlmLoadReport = {
            filename,
            sizeBytes: stats.size,
            elapsedMs,
            bytesPerSecond: lastLlmLoadOutlook ? lastLlmLoadOutlook.bytesPerSecond : 0,
            predictedSeconds: lastLlmLoadOutlook ? lastLlmLoadOutlook.estimatedSeconds : null,
            // Read from the cache copy or from the model's own volume: the card
            // only offers to cache when this is false.
            cached: lastLlmLoadCached,
            at: Date.now(),
          };
          // One sentence, used by the terminal and by the screen, so the two
          // cannot disagree about how long the wait was.
          lastLlmLoadReport.message = loadOutlook.completion({
            filename,
            sizeBytes: stats.size,
            elapsedMs,
            bytesPerSecond: lastLlmLoadReport.bytesPerSecond,
            predictedSeconds: lastLlmLoadReport.predictedSeconds,
          });
          console.log(`  [llm] ${lastLlmLoadReport.message}`);
          // Kept across restarts, so "it used to take four minutes" is a fact
          // the app can still state tomorrow.
          try {
            loadHistory.record(LLM_PREFS_DIR, { ...lastLlmLoadReport, backend: backend.mode });
          } catch (_) {}
        } catch (_) {}
        // It loaded, so whatever the ledger said about this architecture is out
        // of date — success is the strongest evidence there is.
        try {
          if (integrity && integrity.architecture) backendArchLimits.clear(integrity.architecture);
        } catch (_) {}
        updateLlmModelSettings(filename, {
          preferredBackend: backend.key,
          lastBackendMode: llmSettings.backendMode,
          lastBackendBinary: llmSettings.backendBinary,
          lastSettings: {
            threads: llmSettings.threads,
            contextSize: llmSettings.contextSize,
            gpuLayers: llmSettings.gpuLayers,
            cacheTypeK: llmSettings.cacheTypeK,
            cacheTypeV: llmSettings.cacheTypeV,
            batchSize: llmSettings.batchSize,
            ubatchSize: llmSettings.ubatchSize,
            flashAttn: llmSettings.flashAttn,
          },
        });
        return;
      } catch (err) {
        const message = err.message || String(err);
        failures.push({
          backend: backend.mode,
          binary: path.basename(backend.path),
          profile: profile.name,
          // The head of the message is the cause; keeping the tail kept the
          // sign-off and threw the cause away.
          error: message.slice(0, 900),
        });
        console.warn(`  [llm] Load failed on ${backend.mode} (${profile.name}): ${message}`);
        await killLlm();
      }
    }
  }

  } finally {
    llmLoadProgress = null;
  }
  const last = failures[failures.length - 1];
  llmSettings.backendFallbacks = failures;
  const where = last ? ` on ${last.backend} (${last.profile})` : "";
  // A cause without a remedy still leaves the reader guessing, and the three
  // failures seen on real machines each have exactly one answer.
  const hint = explainFailure(last?.error || "");
  // Every backend refused this architecture. Keep that fact against the exact
  // binaries that refused it, so the next attempt is warned before it starts
  // instead of after it dies.
  const refusedArchitecture = unknownArchitecture(last?.error || "");
  if (refusedArchitecture) {
    try {
      backendArchLimits.record({
        architecture: refusedArchitecture,
        backends: sortedCandidates.map((candidate) => candidate.path),
        model: filename,
      });
    } catch (_) {
      // A read-only runtime-state must not turn a load failure into a different
      // load failure.
    }
  }
  throw new Error(
    `Text model failed on all available llama.cpp backends. Last failure${where}: ${last?.error || "unknown error"}` +
      (hint ? `\n\n${hint}` : ""),
  );
}

async function startLlmWithBackend(settings = {}, backend) {
  const filename = path.basename(String(settings.model || ""));
  const modelPath = path.join(LLM_MODELS, filename);
  if (!filename || !pathInside(modelPath, LLM_MODELS) || !fs.existsSync(modelPath)) {
    throw clientError("Select a downloaded GGUF text model first.");
  }
  if (!filename.toLowerCase().endsWith(".gguf")) {
    throw clientError("Text generation requires a .gguf model.");
  }
  // A model kept on an external disk is copied once and loaded from the copy —
  // tens of seconds become a couple of seconds. The copy may sit on either
  // disk, so neither location is assumed here.
  let loadPath = modelPath;
  try {
    const plan = await modelCache.cachedCopyFor(modelPath);
    if (plan.cached && pathInside(plan.cachedPath, plan.cacheDir)) {
      loadPath = plan.cachedPath;
      console.log(`  [llm] Loading ${filename} from the ${plan.onInternalDisk ? "internal disk" : "app"} cache (${plan.sizeGb} GB).`);
    } else if (plan.shouldCache) {
      console.log(`  [llm] ${filename} is on an external volume — the estimate below says what that costs each launch; cache it once from the text model card (or Settings → Text Generation → Performance) to read from the internal disk instead.`);
    }
  } catch (_) {}
  lastLlmLoadCached = loadPath !== modelPath;

  if (!backend) {
    throw new Error("llama.cpp is not installed. Run the platform setup script to install the text backend.");
  }

  // Concurrency: the image backend and the OpenVINO worker stay resident while
  // a text model loads. describeRuntimeConcurrency() only produces warnings.
  const textConcurrency = describeRuntimeConcurrency("text", filename);
  for (const warning of textConcurrency.warnings) {
    console.warn(`  [llm] ${warning.message}`);
  }
  await killLlm();
  PORT_LLM = await findAvailableLlmPort();
  llmError = null;
  llmErrorLines = [];
  llmErrorTail = "";

  const loadProfile = settings.__loadProfile || {};
  let contextSize = Number(loadProfile.contextSize ?? settings.contextSize);
  const isGpu = backendRunsOnGpu(backend);
  if (!contextSize || contextSize <= 0) {
    contextSize = chooseAutoContext(filename, isGpu);
  } else {
    // A context size saved earlier is still respected, but say so when the
    // machine could clearly afford more — otherwise 8192 sticks forever.
    try {
      const { plan } = evaluateContextPlan(filename, isGpu);
      if (plan.contextSize >= contextSize * 2) {
        console.log(
          `  [llm] Using the saved context size ${contextSize}; ${plan.contextSize} would fit in this memory ` +
            `(pool ${plan.poolGb} GB, ${plan.freeGb} GB free). Set it to Auto or raise it in Model settings for a longer memory.`
        );
      }
    } catch (_) {}
    contextSize = Math.max(512, Math.min(LLM_CONTEXT_CEILING, contextSize));
  }

  const isSyclBackend = backend.mode.includes("SYCL") || path.basename(path.dirname(backend.path)).toLowerCase() === "sycl";
  const requestedGpuLayers = Number.isFinite(Number(loadProfile.gpuLayers ?? settings.gpuLayers)) ? Number(loadProfile.gpuLayers ?? settings.gpuLayers) : -1;
  const effectiveGpuLayers = isSyclBackend ? getStableSyclGpuLayers(filename, requestedGpuLayers) : requestedGpuLayers;
  const effectiveFlashAttn = isSyclBackend ? false : (loadProfile.flashAttn ?? (settings.flashAttn !== false));
  const effectiveCacheTypeK = isSyclBackend ? "q4_0" : loadProfile.cacheTypeK || settings.cacheTypeK || llmSettings.cacheTypeK || "q8_0";
  const effectiveCacheTypeV = isSyclBackend ? "q4_0" : loadProfile.cacheTypeV || settings.cacheTypeV || llmSettings.cacheTypeV || "q8_0";
  const effectiveBatchSize = isSyclBackend ? Math.min(256, Number(loadProfile.batchSize ?? settings.batchSize) || llmSettings.batchSize || 512) : Number(loadProfile.batchSize ?? settings.batchSize) || llmSettings.batchSize || 512;
  const effectiveUbatchSize = isSyclBackend ? Math.min(256, Number(loadProfile.ubatchSize ?? settings.ubatchSize) || llmSettings.ubatchSize || 512) : Number(loadProfile.ubatchSize ?? settings.ubatchSize) || llmSettings.ubatchSize || 512;
  const effectiveEnableThinking = isSyclBackend && effectiveGpuLayers === 0 ? false : (loadProfile.enableThinking ?? (settings.enableThinking === true));

  // Automatic memory budget: refuse only when the model cannot possibly fit.
  let textBudget = evaluateModelMemoryBudget({
    targetPaths: [modelPath],
    targetType: "text",
    gpuLayers: effectiveGpuLayers,
  });
  let makeRoomAttempt = { released: [], code: "NOT_ATTEMPTED", reason: "" };
  if (textBudget.blocking) {
    // Before refusing: if an engine that reloads on demand holds the room, take
    // it and measure again.
    const madeRoom = await makeRoomForLoad({
      budget: textBudget,
      wanted: modelName(filename) || filename,
      // startLlm() runs inside runExclusiveLlmOperation, so a chat model given
      // up here is stopped directly rather than queued behind this very load.
      insideLlmLock: true,
    });
    makeRoomAttempt = madeRoom;
    if (madeRoom.released.length > 0) {
      textBudget = evaluateModelMemoryBudget({
        targetPaths: [modelPath],
        targetType: "text",
        gpuLayers: effectiveGpuLayers,
      });
    }
  }
  for (const warning of textBudget.warnings) console.warn(`  [llm] ${warning.message}`);
  if (textBudget.blocking) {
    const governorReason = String(makeRoomAttempt.reason || "").trim();
    const refusal = {
      at: Date.now(),
      model: filename,
      neededGb: textBudget.estimateGb,
      availableGb: textBudget.availableGb,
      released: makeRoomAttempt.released,
      code: makeRoomAttempt.code,
      reason: governorReason || textBudget.blocking.message,
    };
    resourceGovernorStatus.lastRefusal = refusal;
    const message = governorReason
      ? `${textBudget.blocking.message} Nothing could be freed: ${governorReason}`
      : textBudget.blocking.message;
    const error = new Error(message);
    error.governor = refusal;
    throw error;
  }

  llmSettings = {
    ...llmSettings,
    model: filename,
    threads: Math.max(1, Math.min(64, Number(settings.threads) || llmSettings.threads)),
    contextSize: contextSize,
    gpuLayers: effectiveGpuLayers,
    requestedGpuLayers,
    backendMode: backend.mode,
    backendBinary: path.basename(backend.path),
    loadProfile: loadProfile.name || "requested",
    enableThinking: effectiveEnableThinking,
    supportsThinking: /deepseek|qwen3|gemma-4|gemma4|think|r1|e2b|reasoning/i.test(filename),
    // New performance settings
    flashAttn: effectiveFlashAttn,
    cacheTypeK: effectiveCacheTypeK,
    cacheTypeV: effectiveCacheTypeV,
    mlock: settings.mlock || llmSettings.mlock || false,
    mmap: settings.mmap !== false && llmSettings.mmap !== false,
    cachePrompt: settings.cachePrompt !== false && llmSettings.cachePrompt !== false,
    defragThold: Number(settings.defragThold) || llmSettings.defragThold || 0.1,
    batchSize: Math.max(LLM_BATCH_SIZE_MIN, Math.min(LLM_BATCH_SIZE_MAX, effectiveBatchSize)),
    ubatchSize: Math.max(LLM_BATCH_SIZE_MIN, Math.min(LLM_BATCH_SIZE_MAX, effectiveUbatchSize)),
    performanceProfile: settings.performanceProfile || llmSettings.performanceProfile || "balanced",
  };

  // Persist an explicit choice so the next boot starts where this one left off.
  if (typeof settings.mmap === "boolean" || typeof settings.mlock === "boolean") {
    mmapPolicy.writePrefs(LLM_PREFS_DIR, {
      ...(typeof settings.mmap === "boolean" ? { mmap: settings.mmap } : {}),
      ...(typeof settings.mlock === "boolean" ? { mlock: settings.mlock } : {}),
    });
  }

  let mmprojPath = null;
  const lowerFilename = filename.toLowerCase();
  const isMultimodal = isVisionModelFilename(lowerFilename);

  let visionReason = "";
  let visionWarning = "";
  if (isMultimodal) {
    let folderFiles = [];
    try {
      folderFiles = fs.readdirSync(LLM_MODELS);
    } catch (_) {
      // No folder, no projector — the message below says so.
    }
    // The projector has to belong to this model. Borrowing whichever mmproj
    // happens to be in the folder attached a Qwen3VL encoder to gemma-4
    // weights, and the UI then offered vision that could only be wrong.
    const choice = chooseVisionProjector({
      modelFilename: filename,
      files: folderFiles,
      explicit: settings.mmproj || "",
    });
    visionReason = choice.reason;
    visionWarning = choice.warning;
    if (choice.filename) {
      mmprojPath = path.join(LLM_MODELS, choice.filename);
    }
    if (visionWarning) console.log(`  [llm] ${visionWarning}`);
    else if (!choice.filename) console.log(`  [llm] ${choice.reason} — loading as text-only.`);
    else console.log(`  [llm] Vision projector ${choice.filename} (${choice.reason}).`);
  }

  const args = [
    "--model", loadPath,
    "--host", "127.0.0.1",
    "--port", String(PORT_LLM),
    "-lv", "1",
    "--ctx-size", String(llmSettings.contextSize),
    "--threads", String(llmSettings.threads),
    "--n-gpu-layers", String(llmSettings.gpuLayers),
    "--parallel", "1",
    "--cache-type-k", String(llmSettings.cacheTypeK),   // ✅ KV cache quantization K
    "--cache-type-v", String(llmSettings.cacheTypeV),   // ✅ KV cache quantization V
    "--cache-prompt",                        // ✅ Prompt caching for multi-turn (major UX win)
    "--ctx-checkpoints", "8",                // ✅ Context shifting recovery
    "--poll", "30",                          // ✅ More aggressive polling
    "--metrics",                             // ✅ Metrics endpoint for tuning
    "--batch-size", String(llmSettings.batchSize),       // ✅ Prompt processing batch
    "--ubatch-size", String(llmSettings.ubatchSize),     // ✅ Micro-batch size
  ];
  if (llmSettings.flashAttn) {
    args.push("--flash-attn", "on");
  }

  // Tool calling. Without --jinja llama-server ignores the `tools` array, so an
  // offline coding agent (Claude Code, OpenCode) answers in prose and never
  // edits a file. Added only when this build advertises the flag, so an older
  // backend still starts; LUKE_LLM_NO_JINJA=1 opts out per machine.
  const toolArgs = toolCallingArgs({ binaryPath: backend.path });
  for (const extra of toolArgs) {
    if (!args.includes(extra)) args.push(extra);
  }
  llmSettings.toolCalling = toolArgs.length > 0;

  if (isSyclBackend) {
    args.push("--no-warmup");
  }
  
  // CPU mode: lock memory to prevent OS paging (critical for consistent speed)
  const isGpuMode = backend.mode.includes("GPU") || backend.mode.includes("CUDA") ||
                    backend.mode.includes("HIP") || backend.mode.includes("ROCm") ||
                    backend.mode.includes("Vulkan") || backend.mode.includes("Metal") ||
                    backend.mode.includes("SYCL");
  if (!isGpuMode && llmSettings.mlock) {
    args.push("--mlock");                    // ✅ Prevent OS swapping on CPU
  }
  
  // All modes: memory-mapped loading for faster startup — unless this model sits
  // on a filesystem where mmap is pathological. Measured: 9 GB on exFAT spent
  // three minutes in map faults (1 GB resident, 0.3% CPU) and timed out, then
  // the same file with --no-mmap loaded in 33 s. Silence is what made that bug
  // survive, so the override is always logged.
  const requestedMmap = llmSettings.mmap !== false;
  const mmapDecision = decideMmapForModel(requestedMmap, loadPath);
  if (mmapDecision.mmap) {
    args.push("--mmap");                     // ✅ Faster model loading
  } else {
    // llama.cpp has mmap ON by default, so omitting --mmap does not turn it off.
    // Saying nothing here is what let an exFAT model keep the pathological path
    // while the app reported mmap:true in its own response.
    args.push("--no-mmap");
    if (mmapDecision.reason) console.log(`  [llm] ${mmapDecision.reason}`);
  }
  // Say how long the read itself will take, measured on the model's own volume.
  // A 9 GB checkpoint on a slow external disk is disk-bound end to end, and
  // "cache it in Settings" without a number is advice nobody acts on.
  if (!llmLoadOutlookPrinted) {
    llmLoadOutlookPrinted = true;
    try {
      const stats = fs.statSync(loadPath);
      const speed = loadOutlook.volumeSpeed(loadPath);
      const outlook = loadOutlook.outlook({
        filename,
        sizeBytes: stats.size,
        volume: describeVolumeLabel(loadPath),
        bytesPerSecond: speed ? speed.bytesPerSecond : 0,
        cached: loadPath !== modelPath,
        mmapDisabled: !mmapDecision.mmap,
      });
      if (outlook && outlook.message) console.log(`  [llm] ${outlook.message}`);
      lastLlmLoadOutlook = outlook
        ? { ...outlook, filename, sizeBytes: stats.size, bytesPerSecond: speed ? speed.bytesPerSecond : 0, filesystem: mmapPolicy.filesystemTypeForPath(mmapPolicy.mountTableText(), loadPath) }
        : null;
    } catch (_) {}
  }

  // Report the flag that was actually launched, not the preference that was
  // asked for: /api/llm/start used to echo mmap:true for a process started with
  // --no-mmap, which made the override impossible to confirm from outside.
  llmSettings.mmap = mmapDecision.mmap;
  lastMmapDecision = {
    model: filename,
    requested: requestedMmap,
    effective: mmapDecision.mmap,
    reason: mmapDecision.reason,
    filesystem: mmapPolicy.filesystemTypeForPath(mmapPolicy.mountTableText(), loadPath),
    loaded: true,
    at: Date.now(),
  };
  
  if (llmSettings.enableThinking === false) {
    args.push("--reasoning", "off");           // ✅ Disable reasoning/thinking completely
  } else if (llmSettings.supportsThinking) {
    args.push("--reasoning", "on");            // ✅ Enable reasoning for supported models
  }
  if (llmSettings.enableThinking === true && llmSettings.supportsThinking) {
    args.push("--reasoning-format", "deepseek"); // ✅ Extract thoughts into reasoning_content
  }
  // Speculative decoding: a small draft model guesses ahead and the big model
  // only checks, which is where most of the speed comes from.
  if (llmSettings.draftModel) {
    const draftPath = path.join(LLM_MODELS, path.basename(String(llmSettings.draftModel)));
    if (fs.existsSync(draftPath)) {
      args.push(...draftArgs({
        draftModelPath: draftPath,
        isGpuMode,
        draftMax: Number(llmSettings.draftMax) || 0,
        draftMin: Number(llmSettings.draftMin) || 0,
      }));
      console.log(`  [llm] Speculative decoding on with ${path.basename(draftPath)}.`);
    } else {
      console.warn(`  [llm] Draft model ${llmSettings.draftModel} is not in the model folder, so it was skipped.`);
    }
  }
  if (mmprojPath) {
    args.push("--mmproj", mmprojPath);
  }
  llmSettings.supportsVision = Boolean(mmprojPath);
  llmSettings.mmproj = mmprojPath ? path.basename(mmprojPath) : null;
  llmSettings.visionMode = mmprojPath ? "mmproj" : "none";
  llmSettings.visionStatus = mmprojPath
    ? `Using projector ${path.basename(mmprojPath)}${visionWarning ? ` — ${visionWarning}` : ""}`
    : (isMultimodal ? (visionReason || "Matching mmproj projector not found") : "Model is text-only");
  const spawnEnv = { ...process.env };
  const backendDir = path.dirname(backend.path);
  
  // Platform library paths
  if (osPlatform === "linux") {
    spawnEnv.LD_LIBRARY_PATH = backendDir + (spawnEnv.LD_LIBRARY_PATH ? `:${spawnEnv.LD_LIBRARY_PATH}` : "");
  } else if (osPlatform === "darwin") {
    spawnEnv.DYLD_LIBRARY_PATH = backendDir + (spawnEnv.DYLD_LIBRARY_PATH ? `:${spawnEnv.DYLD_LIBRARY_PATH}` : "");
  }
  
  // CUDA-specific optimizations
  if (backend.mode.includes("CUDA")) {
    // Multi-GPU: increase command buffer size (reduces CPU stalls)
    spawnEnv.CUDA_SCALE_LAUNCH_QUEUES = spawnEnv.CUDA_SCALE_LAUNCH_QUEUES || "4x";
    
    // Linux: allow swapping to system RAM when VRAM exhausted
    if (osPlatform === "linux") {
      spawnEnv.GGML_CUDA_ENABLE_UNIFIED_MEMORY = spawnEnv.GGML_CUDA_ENABLE_UNIFIED_MEMORY || "1";
    }
  }
  
  // SYCL-specific optimizations (Intel Arc/Graphics)
  if (backend.mode.includes("SYCL")) {
    spawnEnv.ZES_ENABLE_SYSMAN = "1";
  }

  console.log("  [llm] Starting:", backend.path, args.join(" "));
  // Budgeted as if resident from this moment: a concurrent image load must see
  // these weights instead of pretending the machine is still empty.
  llmModelLoadingBytes = estimateModelBytes(loadPath);
  const proc = spawn(backend.path, args, { stdio: "pipe", env: spawnEnv });
  const procSeq = ++llmProcSeq;
  llmProc = proc;
  llmStartedAt = Date.now();
  proc.stdout.on("data", (data) => {
    if (llmProc !== proc) return;
    noteLlmLoadOutput(data.toString());
    process.stdout.write("  [llm] " + data.toString());
  });
  proc.stderr.on("data", (data) => {
    if (llmProc !== proc) return;
    const output = data.toString();
    // Whatever llama.cpp prints is the only honest progress report there is:
    // "load_tensors" slowly climbing, or an error nobody would otherwise see.
    noteLlmLoadOutput(output);
    process.stderr.write("  [llm-err] " + output);
    memoryCalibration.scan(output);
    // "KV self size  =  604.00 MiB" is the exact cost of this context for this
    // model. Remembering it lets the next start pick the largest window that
    // really fits instead of guessing from the file size.
    const kvMib = parseKvSelfSizeMib(output);
    if (kvMib > 0 && llmSettings.contextSize) {
      recordKvProfile(
        path.join(ROOT, "app", "runtime-state"),
        filename,
        { contextSize: Number(llmSettings.contextSize), kvMib },
      );
    }
    if (/Vulkan\d+\s*:/i.test(output)) llmSettings.backendMode = "Vulkan GPU";
    else if (/CUDA\d+\s*:/i.test(output)) llmSettings.backendMode = "CUDA GPU";
    else if (/(HIP|ROCm)\d*\s*:/i.test(output)) llmSettings.backendMode = "ROCm GPU";
    else if (/SYCL\d+\s*:/i.test(output)) llmSettings.backendMode = "SYCL GPU";
    else if (/Metal/i.test(output) && /GPU|device/i.test(output)) llmSettings.backendMode = "Metal GPU";
    else if (/\-\s+CPU\s+:/i.test(output) && llmSettings.backendMode.startsWith("Auto")) llmSettings.backendMode = "CPU";
    rememberLlmError(output);
  });
  proc.on("exit", (code) => {
    if (llmProc !== proc) {
      console.log("  [llm] stale process exited with code", code);
      return;
    }
    llmReady = false;
    llmProc = null;
    llmModelLoadingBytes = 0;
    if (code !== 0 && code !== null && !llmError) llmError = `llama.cpp exited with code ${code}`;
    console.log("  [llm] exited with code", code, `(process ${procSeq})`);
  });

  await waitForLlmReady(backend.key === "cpu" ? 720 : 360, proc, filename);
}

async function startBackend(settings = {}) {
  const requestedSettings = { ...currentSettings, ...settings };
  if (!requestedSettings.model) requestedSettings.model = getDefaultModel();
  // Concurrency: any loaded text model stays resident while the image backend
  // starts. Loading one runtime never unloads another one.
  const imageConcurrency = describeRuntimeConcurrency("image", requestedSettings.model);
  for (const warning of imageConcurrency.warnings) {
    console.warn(`  [backend] ${warning.message}`);
  }
  if (settings.backendType === "openvino-npu") {
    await startOpenVinoWorker(settings);
    return;
  }
  await killOpenVinoWorker();
  backendError = null;
  currentSettings = requestedSettings;
  if (!currentSettings.model) {
    console.log("  [backend] No model found in app/models/ — backend not started");
    return;
  }

  const modelLoadIssue = getModelLoadIssue(currentSettings.model);
  if (modelLoadIssue) {
    backendError = modelLoadIssue;
    backendLoadState = {
      active: false,
      phase: "Model load blocked",
      progress: 0,
      current: 0,
      total: 0,
      speed: "",
      model: path.basename(currentSettings.model),
      backendMode: "",
      backendBinary: "",
      device: "",
    };
    throw new Error(modelLoadIssue);
  }

  // The same guard in the other direction.
  await waitForOtherModelLoad({ target: "image" });

  PORT_BACKEND = Number(settings.backendPort) > 0 ? Number(settings.backendPort) : await findAvailableBackendPort();

  const resolvedBackendType = resolveBackendType(currentSettings.useGpu, currentSettings.backendType, currentSettings.model);
  currentSettings.backendType = resolvedBackendType;
  currentSettings.useGpu = resolvedBackendType !== "cpu";
  // Automatic memory budget: refuse only when the model cannot possibly fit.
  const imageModelPath = path.isAbsolute(String(currentSettings.model))
    ? String(currentSettings.model)
    : path.join(MODELS, String(currentSettings.model));
  // A multi-file set is three files in memory at once, so budgeting the diffusion
  // model alone under-reports by the size of the VAE plus the text encoder — 2.8 GB
  // on a Z-Image set, which is the difference between a 5.2 GB load on a 16 GB Mac
  // and an out-of-memory kill halfway through the first image.
  const budgetPaths = [imageModelPath];
  const budgetSet = resolveModelSet(imageModelPath);
  if (budgetSet && budgetSet.missing.length === 0) {
    for (const companion of [budgetSet.vae, budgetSet.textEncoder]) {
      if (!companion) continue;
      budgetPaths.push(companion === budgetSet.textEncoder && budgetSet.textEncoderPath
        ? budgetSet.textEncoderPath
        : path.join(MODELS, companion));
    }
  }
  // Is this load replacing another image model? Then that model's bytes are the
  // ones being freed, and counting them against this load refused every swap:
  // "Not enough memory ... 7.04 GB is already loaded" for a like-for-like change
  // of quant on the same architecture.
  const replacingImageModel = Boolean(backendProc || backendReady) && Boolean(currentSettings.model);
  const replacedKinds = replacingImageModel ? ["image", "image-loading"] : [];

  let imageBudget = evaluateModelMemoryBudget({
    targetPaths: budgetPaths,
    targetType: "image",
    gpuLayers: currentSettings.useGpu ? -1 : 0,
    ignoreKinds: replacedKinds,
  });
  if (imageBudget.blocking) {
    // The same trade in the other direction: a chat model reloads the moment the
    // next message arrives, so it may give up its room to an image load.
    const madeRoom = await makeRoomForLoad({
      budget: imageBudget,
      wanted: modelName(currentSettings.model) || "the image model",
      // Not inside the LLM lock, so a chat model given up here queues behind
      // whatever it is doing instead of being stopped mid-answer.
      insideLlmLock: false,
      keepIds: replacingImageModel ? ["image"] : [],
    });
    if (madeRoom.released.length > 0) {
      imageBudget = evaluateModelMemoryBudget({
        targetPaths: budgetPaths,
        targetType: "image",
        gpuLayers: currentSettings.useGpu ? -1 : 0,
        // Still ignoring the model being replaced: this backend is about to be
        // killed by the caller, so its bytes are not a reason to refuse.
        ignoreKinds: replacedKinds,
      });
    }
  }
  for (const warning of imageBudget.warnings) console.warn(`  [backend] ${warning.message}`);
  if (imageBudget.blocking) throw new Error(imageBudget.blocking.message);

  // Load the image model off the internal disk when a copy is already there —
  // the same thing startLlmWithBackend does for a GGUF. A Core ML bundle is tens
  // of thousands of small files, which a spinning external disk reads very
  // slowly, so this is where an image model's "it takes a minute every time"
  // usually comes from. Only the *verified* copy is used: same file count, same
  // bytes, same newest mtime as the model the user manages, and the original is
  // never moved or edited.
  let imageLoadPath = imageModelPath;
  try {
    const imageCachePlan = await modelCache.cachedCopyFor(imageModelPath);
    if (imageCachePlan.cached && pathInside(imageCachePlan.cachedPath, imageCachePlan.cacheDir)) {
      imageLoadPath = imageCachePlan.cachedPath;
      const where = imageCachePlan.onInternalDisk ? "internal disk" : "app";
      const shape = imageCachePlan.isDirectory ? `${imageCachePlan.fileCount} files, ${imageCachePlan.sizeGb} GB` : `${imageCachePlan.sizeGb} GB`;
      console.log(`  [backend] Loading ${path.basename(imageModelPath)} from the ${where} cache (${shape}).`);
    } else if (imageCachePlan.shouldCache) {
      console.log(`  [backend] ${path.basename(imageModelPath)} is on an external volume — cache it once from the image model card to load it from the internal disk instead.`);
    }
  } catch (_) {}

  const backendPath = selectBackendPath(currentSettings.useGpu, currentSettings.backendType, currentSettings.model);
  if (!backendPath) {
    const setupHint = resolvedBackendType === "apple-npu"
      ? "CoreML Python environment is not set up. Run scripts/setup/setup-coreml-npu.sh first."
      : resolvedBackendType === "cpu" && osPlatform === "win32"
        ? "Windows CPU backend is not installed. Run scripts/setup.ps1 again so app/backend/win/cpu is created."
        : "No compatible backend executable was found.";
    throw new Error(setupHint);
  }
  const backendMode = getBackendMode(backendPath, currentSettings.useGpu, currentSettings.backendType);
  currentSettings.backendMode = backendMode;
  currentSettings.backendBinary = path.basename(backendPath);

  // From here until the backend answers, these bytes are already spoken for.
  imageModelLoadingBytes = estimateImageModelBytes(imageLoadPath);
  backendLoadState = {
    active: true,
    phase: "Starting backend...",
    progress: 0,
    current: 0,
    total: 0,
    speed: "",
    model: path.basename(currentSettings.model),
    backendMode,
    backendBinary: path.basename(backendPath),
    device: "",
  };

  let runThreads = parseInt(currentSettings.threads) || 4;
  if (currentSettings.useGpu) {
    runThreads = Math.min(4, runThreads);
  }

  let args = [];
  const requestedBackend = resolveBackendType(currentSettings.useGpu, currentSettings.backendType, currentSettings.model);
  const selectedVulkanBackend = requestedBackend === "vulkan" ? getPreferredVulkanBackendName() : "";

  const supportsFlags = backendSupportsFlags[backendPath] !== false;

  if (requestedBackend === "apple-npu") {
    args = [
      path.join(ROOT, "scripts", "workers", "coreml_server.py"),
      "--listen-port", String(PORT_BACKEND),
      // The cache copy's folder name is hash-prefixed, so the model the user
      // picked is named separately: the worker still knows which reference
      // config (tokenizer/scheduler) these weights belong to.
      "--model-version", String(currentSettings.model || "").trim() || path.basename(imageModelPath),
      "--model",       imageLoadPath,
      "--steps",       String(currentSettings.steps),
      "--cfg-scale",   String(currentSettings.cfgScale),
    ];
  } else {
    // A multi-file set launches from --diffusion-model, with its VAE and text
    // encoder named separately. Everything else below is untouched: a single-file
    // checkpoint still takes the `--model` path it always did, which is what keeps
    // this change from reaching the models that already work.
    const modelSet = resolveModelSet(imageLoadPath);
    const useModelSet = modelSet && modelSet.missing.length === 0 &&
      modelSet.vae && modelSet.textEncoder;

    if (useModelSet) {
      // Steps, CFG and sampler are passed exactly as the single-file path passes
      // them. The per-request body from image-quality.cjs already carries the
      // family's own values, and overriding them here as well would give two
      // places the sampler is decided — the drift that module exists to prevent.
      args = [
        "--listen-port", String(PORT_BACKEND),
        // imageLoadPath honours the internal-disk cache for an external volume.
        "--diffusion-model", path.basename(imageLoadPath) === modelSet.diffusionModel
          ? imageLoadPath
          : path.join(MODELS, modelSet.diffusionModel),
        "--vae",             path.join(MODELS, modelSet.vae),
        // Its real location: a Qwen3 encoder kept for the Text workspace lives in
        // app/llm-models/, and llama.cpp does not care which folder it is in.
        "--llm",             modelSet.textEncoderPath || path.join(MODELS, modelSet.textEncoder),
        "--steps",           String(currentSettings.steps),
        "--cfg-scale",       String(currentSettings.cfgScale),
        "--sampling-method", currentSettings.sampler,
        "--threads",         String(runThreads),
      ];
      console.log(
        `  [backend] Launching ${modelSet.architecture} as a set: ` +
        `${modelSet.diffusionModel} + ${modelSet.vae} + ${modelSet.textEncoder}.`
      );
      // These sets are 5–8 GB on a 16 GB machine; the text encoder is the part it
      // can afford to page out between prompts. Only sent when the binary knows
      // the flag, so an older backend cannot be broken by it.
      if (supportsFlags) {
        args.push("--offload-to-cpu");
      }
    } else {
    args = [
      "--listen-port", String(PORT_BACKEND),
      "--model",       imageLoadPath,
      "--steps",       String(currentSettings.steps),
      "--cfg-scale",   String(currentSettings.cfgScale),
      "--sampling-method", currentSettings.sampler,
      "--threads",     String(runThreads),
    ];
    }

    if (requestedBackend === "cpu") {
      if (supportsFlags) {
        args.push("--backend", "cpu", "--params-backend", "cpu");
      }
      args.push("--rng", "cpu", "--sampler-rng", "cpu");
  } else if (requestedBackend === "vulkan") {
    if (supportsFlags) {
      args.push("--backend", selectedVulkanBackend, "--params-backend", selectedVulkanBackend);
    }
    args.push("--rng", "cpu", "--sampler-rng", "cpu");
  } else if (requestedBackend === "cuda") {
    if (supportsFlags) {
      args.push("--backend", "cuda0", "--params-backend", "cuda0");
    }
    args.push("--rng", "cuda", "--sampler-rng", "cuda");
  } else if (requestedBackend === "rocm") {
    if (supportsFlags) {
      args.push("--backend", "rocm0", "--params-backend", "rocm0");
    }
    args.push("--rng", "cpu", "--sampler-rng", "cpu");
  } else if (requestedBackend === "metal") {
    args.push("--rng", "cpu", "--sampler-rng", "cpu");
  }

  }

  if (requestedBackend === "vulkan" && selectedVulkanBackend) {
    currentSettings.backendDevice = selectedVulkanBackend;
    backendLoadState.device = selectedVulkanBackend;
  }

  if (requestedBackend !== "apple-npu") {
    if (currentSettings.vaeTiling) {
      args.push("--vae-tiling");
    }
    if (currentSettings.vaeOnCpu) {
      args.push("--vae-on-cpu");
    }
    if (currentSettings.flashAttn) {
      if (requestedBackend === "cuda") {
        args.push("--diffusion-fa");
      } else {
        args.push("--fa");
      }
    }
  }

  // Build environment for Linux backends so bundled .so libraries are found.
  // Official Linux releases ship libstable-diffusion.so next to the executable.
  const spawnEnv = { ...process.env };
  if (osPlatform === "linux") {
    const extraLibs = [];
    if (requestedBackend === "rocm") {
      extraLibs.push(path.dirname(BACKEND_PATHS.linuxRocm));
    } else if (requestedBackend === "vulkan") {
      extraLibs.push(path.dirname(BACKEND_PATHS.linuxVulkan));
    } else if (requestedBackend === "cpu") {
      extraLibs.push(path.dirname(BACKEND_PATHS.linuxCpu));
    } else if (requestedBackend === "cuda") {
      extraLibs.push(path.dirname(BACKEND_PATHS.linuxCuda));
    }
    if (extraLibs.length > 0) {
      const existing = spawnEnv.LD_LIBRARY_PATH || "";
      spawnEnv.LD_LIBRARY_PATH = extraLibs.join(":") + (existing ? ":" + existing : "");
    }
  } else if (osPlatform === "darwin" && requestedBackend !== "apple-npu") {
    const existing = spawnEnv.DYLD_LIBRARY_PATH || "";
    const backendDir = path.dirname(BACKEND_PATHS.mac);
    spawnEnv.DYLD_LIBRARY_PATH = backendDir + (existing ? ":" + existing : "");
  }

  console.log("  [backend] Starting:", path.basename(backendPath), args.join(" "));
  backendReady = false;

  const procSeq = ++backendProcSeq;
  const proc = spawn(backendPath, args, { stdio: "pipe", env: spawnEnv });
  backendProc = proc;
  startBackendReadyPoll();
  const coremlLoadHeartbeat = startCoreMLLoadHeartbeat(proc);

  proc.stdout.on("data", d => {
    const output = d.toString();
    process.stdout.write("  [sd] " + output);
    updateCoreMLLoadProgress(output);
    const cleanOutput = stripAnsi(output);
    if (cleanOutput.includes("listening on")) {
      markBackendReady();
    }
    
    const lines = output.split(/[\r\n]+/);
    for (const line of lines) {
      const cleanLine = stripAnsi(line);
      if (!cleanLine.trim()) continue;
      
      if (cleanLine.includes("listening on")) {
        markBackendReady();
      }

      if (cleanLine.includes("loading model from")) {
        backendLoadState.active = true;
        backendLoadState.phase = "Loading model weights...";
        backendLoadState.progress = Math.max(backendLoadState.progress, 1);
      }

      if (cleanLine.includes("model files processing completed")) {
        backendLoadState.active = true;
        backendLoadState.phase = "Initializing model...";
        backendLoadState.progress = Math.max(backendLoadState.progress, 95);
        imageModelResidentBytes = estimateImageModelBytes(
          path.isAbsolute(String(currentSettings.model || ""))
            ? String(currentSettings.model)
            : path.join(MODELS, String(currentSettings.model || ""))
        );
        imageModelLoadingBytes = 0;
      }

      const loadMatch = cleanLine.match(/\|\s*(\d+)\/(\d+)\s*-\s*([^|]+)$/);
      if (loadMatch && !cleanLine.includes("it/s") && !cleanLine.includes("s/it")) {
        const current = parseInt(loadMatch[1], 10);
        const total = parseInt(loadMatch[2], 10);
        const progress = total > 0 ? Math.round((current / total) * 100) : 0;
        const isCoreML = currentSettings.backendType === "apple-npu" || total <= 10;
        const phaseDesc = isCoreML ? stripAnsi(loadMatch[3]).trim() : "Loading model weights...";
        const speedDesc = isCoreML ? "" : stripAnsi(loadMatch[3]).trim();
        backendLoadState = {
          ...backendLoadState,
          active: !backendReady,
          phase: phaseDesc,
          progress: Math.max(backendLoadState.progress, Math.min(99, progress)),
          current,
          total,
          speed: speedDesc,
        };
      }
      
      if (cleanLine.includes("generate_image") || cleanLine.includes("generating image")) {
        generationState.active = true;
        generationState.step = 0;
        generationState.steps = 0;
        generationState.speed = "";
        generationState.decoding = false;
      }
      
      if (cleanLine.includes("decoding") && generationState.active) {
        generationState.decoding = true;
      }
      
      const match = cleanLine.match(/\|\s*[^|]*\s*\|\s*(\d+)\/(\d+)\s*-\s*([\d.]+\s*(?:it\/s|s\/it))/);
      if (match) {
        generationState.active = true;
        if (!generationState.decoding) {
          generationState.step = parseInt(match[1], 10);
          generationState.steps = parseInt(match[2], 10);
          generationState.speed = match[3].trim();
        }
      }
      
      if (cleanLine.includes("generate_image completed")) {
        generationState.active = false;
        generationState.step = 0;
        generationState.steps = 0;
        generationState.speed = "";
        generationState.decoding = false;
      }
    }
  });

  proc.stderr.on("data", d => {
    const output = d.toString();
    process.stderr.write("  [sd-err] " + output);
    memoryCalibration.scan(output);
    updateCoreMLLoadProgress(output);
    const cleanOutput = stripAnsi(output);
    const runtimeLinkerError = describeLinuxRuntimeLinkerError(cleanOutput);
    if (runtimeLinkerError) {
      backendError = runtimeLinkerError;
      backendLoadState.phase = "Linux runtime is too old for this backend";
    }
    const deviceMatch = cleanOutput.match(/Device\s+\d+:\s*([^,\r\n]+)/);
    if (deviceMatch) {
      backendLoadState.device = deviceMatch[1].trim();
      currentSettings.backendDevice = backendLoadState.device;
    }
    const metalDeviceMatch = cleanOutput.match(/GPU name:\s*([^\r\n]+)/);
    if (metalDeviceMatch) {
      backendLoadState.device = metalDeviceMatch[1].trim();
      currentSettings.backendDevice = backendLoadState.device;
    }
    if (cleanOutput.includes("ggml_cuda_init")) {
      backendLoadState.backendMode = "CUDA GPU";
      currentSettings.backendMode = "CUDA GPU";
    }
    if (cleanOutput.includes("ggml_vulkan")) {
      backendLoadState.backendMode = "Vulkan GPU";
      currentSettings.backendMode = "Vulkan GPU";
    }
    if (cleanOutput.includes("ggml_hip") || cleanOutput.includes("ggml_rocm")) {
      backendLoadState.backendMode = "ROCm GPU";
      currentSettings.backendMode = "ROCm GPU";
    }
    if (cleanOutput.includes("ggml_metal")) {
      backendLoadState.backendMode = "Metal GPU";
      currentSettings.backendMode = "Metal GPU";
    }
    if (cleanOutput.includes("[ERROR]")) {
      const nextError = describeBackendError(cleanOutput.trim(), currentSettings.model);
      const hasSpecificFileError = String(backendError || "").includes("incomplete or corrupted");
      const isGenericContextError = cleanOutput.includes("new_sd_ctx_t failed");
      if (!(hasSpecificFileError && isGenericContextError)) {
        backendError = nextError;
      }
    }
  });
  proc.on("exit", (code, signal) => {
    if (coremlLoadHeartbeat) clearInterval(coremlLoadHeartbeat);
    if (backendProc !== proc) {
      console.log("  [backend] stale process exited with code", code, signal ? `(signal ${signal})` : "", `(process ${procSeq})`);
      return;
    }
    backendReady = false;
    backendProc  = null;
    console.log("  [backend] exited with code", code, signal ? `(signal ${signal})` : "", `(process ${procSeq})`);
    if (code !== null && code !== 0) {
      if (!backendError) {
        backendError = describeBackendExitCode(code, currentSettings.backendBinary || BACKEND_PATH);
      }
    }
    backendLoadState.active = false;
    // It never became resident, so nothing is holding these bytes either.
    imageModelLoadingBytes = 0;
    generationState.active = false;
    generationState.step = 0;
    generationState.steps = 0;
    generationState.speed = "";
    generationState.decoding = false;

    // Force a VRAM poll to update free memory space
    setTimeout(() => pollNvidiaVram(true), 1000);
  });
}

// ── Model Downloader ─────────────────────────────────────────────────────────
let downloadState = {
  active: false,
  filename: "",
  progress: 0,
  speed: "0 MB/s",
  eta: 0,
  totalBytes: 0,
  downloadedBytes: 0,
  error: null
};
let activeDownload = null;
const activeModelDownloads = new Map();
const MAX_PARALLEL_MODEL_DOWNLOADS = 4;

function makeModelDownloadId(kind, filename) {
  return `${kind || "model"}:${filename || Date.now()}`;
}

/**
 * ".part" files left in a model folder, which no other screen shows.
 *
 * Only files, never directories, and capped: this runs on every poll of a panel
 * that refreshes once a second.
 */
function listPartialDownloads(dirs) {
  const found = [];
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (_) {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".part")) continue;
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile()) continue;
        found.push({
          filename: name.slice(0, -".part".length),
          partialFile: name,
          bytes: stat.size,
          folder: path.basename(dir),
          modified: stat.mtimeMs,
        });
      } catch (_) {}
      if (found.length >= 20) return found;
    }
  }
  return found;
}

function summarizeModelDownloads() {
  const downloads = Array.from(activeModelDownloads.values()).map((job) => ({
    id: job.id,
    active: job.active,
    filename: job.filename,
    progress: job.progress,
    speed: job.speed,
    eta: job.eta,
    totalBytes: job.totalBytes,
    downloadedBytes: job.downloadedBytes,
    error: job.error,
    kind: job.kind,
    startedAt: job.startedAt || null,
  }));
  const active = downloads.filter((job) => job.active);
  if (active.length === 0) {
    const last = downloads[downloads.length - 1];
    return {
      active: false,
      filename: last?.filename || downloadState.filename || "",
      progress: last?.progress || downloadState.progress || 0,
      speed: last?.speed || downloadState.speed || "0 MB/s",
      eta: last?.eta || downloadState.eta || 0,
      totalBytes: last?.totalBytes || downloadState.totalBytes || 0,
      downloadedBytes: last?.downloadedBytes || downloadState.downloadedBytes || 0,
      error: last?.error || downloadState.error || null,
      kind: last?.kind || downloadState.kind || "model",
      startedAt: last?.startedAt || null,
      downloads,
    };
  }
  const totalBytes = active.reduce((sum, job) => sum + (Number(job.totalBytes) || 0), 0);
  const downloadedBytes = active.reduce((sum, job) => sum + (Number(job.downloadedBytes) || 0), 0);
  return {
    active: true,
    filename: active.map((job) => job.filename).join(", "),
    progress: totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : -1,
    speed: `${active.length} active`,
    eta: 0,
    totalBytes,
    downloadedBytes,
    error: null,
    kind: "multi",
    downloads,
  };
}

function startOpenVinoModelDownload(modelId) {
  if (downloadState.active) {
    // Silently returning here let the route answer "download started" while
    // nothing started.
    const busy = new Error("A model download is already in progress.");
    busy.statusCode = 409;
    throw busy;
  }
  const npuInfo = getOpenVinoNpuInfo();
  if (!npuInfo.supported) {
    // The runtime being absent is a precondition of the request, not a
    // failure of the server — 500 here used to say the app is broken when
    // it only said the setup script has not been run.
    const unsupported = new Error(npuInfo.reason || "OpenVINO NPU runtime is not available.");
    unsupported.statusCode = 409;
    throw unsupported;
  }
  const model = OPENVINO_NPU_MODELS.find((item) => item.id === modelId);
  if (!model) {
    const unknown = new Error("Unknown OpenVINO model.");
    unknown.statusCode = 400;
    throw unknown;
  }

  const destDir = path.join(OPENVINO_MODELS, model.folder);
  fs.mkdirSync(destDir, { recursive: true });
  downloadState = {
    active: true,
    filename: model.name,
    progress: -1,
    speed: "Downloading snapshot",
    eta: 0,
    totalBytes: 0,
    downloadedBytes: 0,
    error: null,
  };

  const script = [
    "from huggingface_hub import snapshot_download",
    `snapshot_download(repo_id=${JSON.stringify(model.repo)}, local_dir=${JSON.stringify(destDir)}, ignore_patterns=['safety_checker/*','feature_extractor/*','*.safetensors'])`,
    "print('DONE')",
  ].join("\n");
  console.log(`  [openvino-download] Downloading ${model.repo} -> ${destDir}`);
  const proc = spawn(npuInfo.python, ["-c", script], { stdio: "pipe" });
  activeDownload = { process: proc, destPath: destDir, openvino: true };
  proc.stdout.on("data", (data) => process.stdout.write("  [openvino-download] " + data.toString()));
  proc.stderr.on("data", (data) => process.stderr.write("  [openvino-download] " + data.toString()));
  proc.on("exit", (code) => {
    activeDownload = null;
    if (String(downloadState.error || "").toLowerCase().includes("cancelled")) {
      return;
    }
    downloadState.active = false;
    if (code === 0) {
      downloadState.progress = 100;
      downloadState.downloadedBytes = getPathSize(destDir);
      downloadState.totalBytes = downloadState.downloadedBytes;
      downloadState.speed = "Complete";
      cachedBackendOptions = null;
    } else {
      downloadState.error = `OpenVINO model download failed with code ${code}`;
    }
  });
}

const IMAGE_BACKEND_DOWNLOADS = {
  "cpu": {
    id: "cpu",
    label: "CPU",
    url: "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-721-8caa3f9/sd-master-8caa3f9-bin-win-avx2-x64.zip",
    destDir: path.join(ROOT, "app", "backend", "win", "cpu"),
    exeName: "sd-cpu.exe",
    requiredDll: "stable-diffusion.dll",
  },
  "vulkan": {
    id: "vulkan",
    label: "Vulkan GPU",
    url: "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-669-2d40a8b/sd-master-2d40a8b-bin-win-vulkan-x64.zip",
    destDir: path.join(ROOT, "app", "backend", "win", "vulkan"),
    exeName: "sd-vulkan.exe",
    requiredDll: "stable-diffusion.dll",
  },
  "cuda": {
    id: "cuda",
    label: "CUDA GPU",
    url: "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-721-8caa3f9/sd-master-8caa3f9-bin-win-cuda12-x64.zip",
    destDir: path.join(ROOT, "app", "backend", "win", "cuda"),
    exeName: "sd-cuda.exe",
    requiredDll: "stable-diffusion.dll",
  },
};

function listFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function installImageBackendArchive(zipPath, backend) {
  const tempDir = path.join(TOOLS, `image-backend-${backend.id}-extract-${Date.now()}`);
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(backend.destDir, { recursive: true });

    const tar = spawnSync("tar.exe", ["-xf", zipPath, "-C", tempDir], { encoding: "utf8" });
    if (tar.status !== 0) {
      throw new Error((tar.stderr || tar.stdout || "Could not extract backend archive.").trim());
    }

    const files = listFilesRecursive(tempDir);
    const exeSource = files.find((file) => ["sd-server.exe", "sd.exe"].includes(path.basename(file).toLowerCase()));
    const dllSource = files.find((file) => path.basename(file).toLowerCase() === backend.requiredDll.toLowerCase());
    if (!exeSource || !dllSource) {
      throw new Error("Backend archive did not contain the expected stable-diffusion executable and DLL.");
    }

    fs.copyFileSync(exeSource, path.join(backend.destDir, backend.exeName));
    fs.copyFileSync(dllSource, path.join(backend.destDir, backend.requiredDll));
    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      if (ext !== ".dll" && ext !== ".exe") continue;
      if (file === exeSource) continue;
      fs.copyFileSync(file, path.join(backend.destDir, path.basename(file)));
    }

    if (!fs.existsSync(path.join(backend.destDir, backend.exeName)) || !fs.existsSync(path.join(backend.destDir, backend.requiredDll))) {
      throw new Error(`Backend install did not create ${backend.exeName} and ${backend.requiredDll}.`);
    }
    cachedBackendOptions = null;
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function startImageBackendDownload(backendId, redirectCount = 0, redirectUrl = "") {
  if (downloadState.active && redirectCount === 0) {
    throw new Error("Another download is already active.");
  }
  if (osPlatform !== "win32") {
    throw new Error("In-app backend downloads are currently available for Windows image backends.");
  }
  const backend = IMAGE_BACKEND_DOWNLOADS[String(backendId || "").toLowerCase()];
  if (!backend) {
    throw new Error("This backend cannot be installed from the app yet. Use the platform setup script.");
  }

  fs.mkdirSync(TOOLS, { recursive: true });
  const url = redirectUrl || backend.url;
  const filename = `${backend.id}-backend.zip`;
  const destPath = path.join(TOOLS, filename);
  const tempPath = `${destPath}.part`;
  if (redirectCount === 0) {
    try { fs.unlinkSync(tempPath); } catch (_) {}
    downloadState = {
      active: true,
      filename: backend.label,
      progress: 0,
      speed: "0 MB/s",
      eta: 0,
      totalBytes: 0,
      downloadedBytes: 0,
      error: null,
      kind: "backend",
      backendId: backend.id,
    };
  }

  console.log(`  [backend-download] Downloading ${backend.label} backend from ${url}`);
  let downloadFinalized = false;
  const fileStream = fs.createWriteStream(tempPath);
  const failDownload = (message, err = null) => {
    if (downloadFinalized) return;
    downloadFinalized = true;
    downloadState.active = false;
    downloadState.error = message;
    if (err) console.error("  [backend-download]", message, err);
    else console.error("  [backend-download] Failed:", message);
    try { fileStream.close(); } catch (_) {}
    try { fs.unlinkSync(tempPath); } catch (_) {}
    activeDownload = null;
  };

  fileStream.on("error", (err) => failDownload(`Could not write ${filename}: ${err.message}`, err));
  const client = url.startsWith("https") ? https : http;
  const request = client.get(url, {
    headers: {
      "User-Agent": "Uncensored-AI-Studio/1.0 (+https://github.com/techjarves/Uncensored-AI-Studio)",
      "Accept": "application/zip, application/octet-stream, */*",
    },
  }, (response) => {
    activeDownload = { request, fileStream, destPath, tempPath };
    if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
      const nextUrl = response.headers.location ? new URL(response.headers.location, url).toString() : "";
      if (!nextUrl) return failDownload("Redirect response did not include a Location header.");
      if (redirectCount > 10) return failDownload("Too many redirects.");
      downloadState.speed = "Following redirect";
      request.removeAllListeners("error");
      request.destroy();
      response.resume();
      fileStream.close();
      try { fs.unlinkSync(tempPath); } catch (_) {}
      activeDownload = null;
      startImageBackendDownload(backend.id, redirectCount + 1, nextUrl);
      return;
    }
    if (response.statusCode !== 200) {
      return failDownload(describeDownloadHttpError(response.statusCode, url, response.headers));
    }

    const totalBytes = parseInt(response.headers["content-length"], 10) || 0;
    downloadState.totalBytes = totalBytes;
    let downloadedBytes = 0;
    let lastTime = Date.now();
    let lastDownloaded = 0;

    response.on("data", (chunk) => {
      downloadedBytes += chunk.length;
      downloadState.downloadedBytes = downloadedBytes;
      fileStream.write(chunk);
      const now = Date.now();
      const elapsed = (now - lastTime) / 1000;
      if (elapsed >= 0.5) {
        const chunkSpeed = (downloadedBytes - lastDownloaded) / elapsed;
        lastDownloaded = downloadedBytes;
        lastTime = now;
        downloadState.speed = `${(chunkSpeed / (1024 * 1024)).toFixed(1)} MB/s`;
        if (totalBytes > 0) {
          downloadState.progress = Math.round((downloadedBytes / totalBytes) * 100);
          downloadState.eta = Math.round((totalBytes - downloadedBytes) / Math.max(1, chunkSpeed));
        } else {
          downloadState.progress = -1;
          downloadState.eta = -1;
        }
      }
    });

    response.on("aborted", () => failDownload(`Download interrupted before ${backend.label} backend finished.`));
    response.on("error", (err) => failDownload(`Download stream failed before ${backend.label} backend finished.`, err));
    response.on("end", () => {
      if (downloadFinalized) return;
      if (totalBytes > 0 && downloadedBytes !== totalBytes) {
        failDownload(`Download incomplete for ${backend.label}: received ${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)}.`);
        return;
      }
      fileStream.end(() => {
        try {
          try { fs.unlinkSync(destPath); } catch (_) {}
          fs.renameSync(tempPath, destPath);
          downloadState.speed = "Installing";
          downloadState.progress = 95;
          installImageBackendArchive(destPath, backend);
          try { fs.unlinkSync(destPath); } catch (_) {}
          downloadFinalized = true;
          downloadState.active = false;
          downloadState.progress = 100;
          downloadState.downloadedBytes = downloadedBytes;
          downloadState.error = null;
          downloadState.speed = "Complete";
          activeDownload = null;
          console.log(`  [backend-download] Installed ${backend.label} backend`);
        } catch (err) {
          failDownload(`Could not install ${backend.label} backend: ${err.message}`, err);
        }
      });
    });
  });

  request.on("error", (err) => failDownload(err.message, err));
  activeDownload = { request, fileStream, destPath, tempPath };
}

// ── Generation State (Real-time progress parser) ─────────────────────────────
let generationState = {
  active: false,
  step: 0,
  steps: 0,
  speed: "",
  decoding: false,
  backendMode: "",
  backendDevice: "",
};

function resetGenerationState() {
  generationState = {
    active: false,
    step: 0,
    steps: 0,
    speed: "",
    decoding: false,
    backendMode: "",
    backendDevice: "",
  };
}

function describeDownloadHttpError(statusCode, url, headers = {}) {
  const host = (() => {
    try { return new URL(url).hostname; } catch (_) { return ""; }
  })();
  const isHuggingFace = host.includes("huggingface.co") || host.includes("hf.co");
  const hfErrorCode = headers["x-error-code"];
  const hfErrorMessage = headers["x-error-message"];

  if (isHuggingFace && hfErrorCode === "GatedRepo") {
    return `HTTP ${statusCode}: Hugging Face says this model is gated. Open the model page in your browser, accept access/login, then use a Hugging Face token or download the file manually.`;
  }
  if (isHuggingFace && hfErrorMessage) {
    return `HTTP ${statusCode}: Hugging Face rejected the download request: ${hfErrorMessage}`;
  }

  if (statusCode === 401 || statusCode === 403) {
    return isHuggingFace
      ? `HTTP ${statusCode}: Hugging Face rejected the download request. If this model is public, retry after restarting the app; otherwise open the model page in your browser and accept any license/login requirement.`
      : `HTTP ${statusCode}: This download URL requires authorization or permission. Use a public direct download URL.`;
  }
  if (statusCode === 404) {
    return `HTTP 404: Model file not found. Check that the URL points directly to a .safetensors, .gguf, or .ckpt file.`;
  }
  return `HTTP ${statusCode}`;
}

function startModelDownload(url, overrideFilename = null, targetDir = MODELS, kind = "image", redirectCount = 0, existingJobId = null) {
  // Convert HuggingFace viewer URL (/blob/) to direct download URL (/resolve/)
  if (url.includes("huggingface.co") && url.includes("/blob/")) {
    url = url.replace("/blob/", "/resolve/");
  }

  let filename = overrideFilename;
  if (!filename) {
    filename = "model.gguf";
    try {
      const parsed = new URL(url);
      filename = path.basename(parsed.pathname);
    } catch (e) {
      console.error("Failed to parse URL filename:", e);
    }
  }

  const id = existingJobId || makeModelDownloadId(kind, filename);
  const activeCount = Array.from(activeModelDownloads.values()).filter((job) => job.active).length;
  const existingActive = activeModelDownloads.get(id);
  if (!existingJobId && existingActive?.active) {
    throw new Error(`"${filename}" is already downloading.`);
  }
  if (!existingJobId && activeCount >= MAX_PARALLEL_MODEL_DOWNLOADS) {
    throw new Error(`Maximum ${MAX_PARALLEL_MODEL_DOWNLOADS} parallel downloads are already active. Wait for one to finish or cancel one.`);
  }

  const destPath = path.join(targetDir, filename);
  const tempPath = `${destPath}.part`;
  // A partial left by a dropped connection is kept, not deleted: it is what makes a
  // retry resume instead of starting a 3.9 GB transfer again. A redirect is the same
  // transfer, so it neither reads nor clears it — and the old code unlinked here on
  // every first request, throwing away the very bytes the failure message promised
  // to keep.
  let resumeFrom = 0;
  if (redirectCount === 0) {
    try {
      const partial = fs.statSync(tempPath);
      if (partial.isFile() && partial.size > 0) resumeFrom = partial.size;
    } catch (_) {
      resumeFrom = 0;
    }
  }

  const job = activeModelDownloads.get(id) || {
    id,
    active: true,
    filename,
    progress: 0,
    speed: "0 MB/s",
    eta: 0,
    totalBytes: 0,
    downloadedBytes: 0,
    error: null,
    kind,
    // When this transfer began. The panel shows elapsed time, because "has it
    // been going for four seconds or forty minutes" is the question a progress
    // bar without a clock cannot answer — and the one thing that distinguishes a
    // slow download from a stuck one.
    startedAt: Date.now(),
  };
  Object.assign(job, {
    active: true,
    filename,
    // A redirect keeps the original start time: it is the same transfer.
    startedAt: redirectCount > 0 ? job.startedAt || Date.now() : Date.now(),
    progress: redirectCount > 0 ? job.progress : 0,
    speed: redirectCount > 0 ? "Following redirect" : "0 MB/s",
    eta: 0,
    totalBytes: 0,
    downloadedBytes: 0,
    error: null,
    kind,
  });
  activeModelDownloads.set(id, job);
  downloadState = summarizeModelDownloads();

  if (redirectCount > 0) {
    console.log(`  [download] Continuing redirected download of ${filename}`);
  } else {
    console.log(`  [download] Starting download of ${filename} from ${url}`);
  }

  let downloadFinalized = false;
  // `start` puts the first byte at the end of the partial; the stream must open in
  // append mode or it would overwrite what is already there.
  const fileStream = resumeFrom > 0
    ? fs.createWriteStream(tempPath, { flags: "a" })
    : fs.createWriteStream(tempPath);

  const failDownload = (message, err = null) => {
    if (downloadFinalized) return;
    downloadFinalized = true;
    job.active = false;
    job.error = message;
    job.speed = "Failed";
    if (err) {
      console.error("  [download]", message, err);
    } else {
      console.error("  [download] Failed:", message);
    }
    try { fileStream.close(); } catch (_) {}
    // A failed transfer leaves the .part behind on purpose: the next request for
    // this file resumes into it, which matters most on a slow connection, and the
    // status tool reports it as STOPPED rather than IDLE. The one exception is a
    // file shared by several models — the VAE and the text encoder of the Z-Image
    // sets — where a good copy may already be on disk and deleting it would
    // destroy work that was never part of this failed download.
    const sharedCopyIsGood = typeof isModelPart === "function" &&
      isModelPart(filename) &&
      fs.existsSync(destPath) &&
      fs.statSync(destPath).size > 0 &&
      !fs.existsSync(tempPath);
    if (sharedCopyIsGood) {
      try { fs.unlinkSync(tempPath); } catch (_) {}
    }
    activeModelDownloads.delete(id);
    activeModelDownloads.set(id, job);
    downloadState = summarizeModelDownloads();
  };

  fileStream.on("error", (err) => {
    failDownload(`Could not write ${filename}: ${err.message}`, err);
  });
  
  const client = url.startsWith("https") ? https : http;
  const headers = {
    "User-Agent": "Uncensored-AI-Studio/1.0 (+https://github.com/techjarves/Uncensored-AI-Studio)",
    "Accept": "application/octet-stream, application/x-safetensors, */*",
    "Referer": "https://huggingface.co/",
  };
  if (resumeFrom > 0) {
    // Ask for the remainder. Hugging Face's CDN honours this (206), and a server
    // that does not simply sends the whole file again — handled below by starting
    // the partial over rather than appending to it twice.
    headers.Range = `bytes=${resumeFrom}-`;
    console.log(`  [download] Resuming ${filename} at ${formatBytes(resumeFrom)}`);
  }
  const request = client.get(url, { headers }, (response) => {
    // Keep the SAME object in the map, with the handles the cancel path needs.
  //
  // This used to be `{ ...job, request, fileStream, destPath, tempPath }`: a copy in
  // the map while the data handler kept updating the original reference. The result
  // was a download that ran to completion reporting 0 bytes and 0% — "Preparing"
  // for the whole transfer, then straight to done. The handles must be attached to
  // the live object rather than a snapshot of it, because Stop reads them back off
  // whatever the map holds.
  job.request = request;
  job.fileStream = fileStream;
  job.destPath = destPath;
  job.tempPath = tempPath;
  activeModelDownloads.set(id, job);
    // Handle redirects (HuggingFace resolve URLs redirect to Cloudfront/S3)
    if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
      const redirectUrl = response.headers.location ? new URL(response.headers.location, url).toString() : "";
      if (!redirectUrl) {
        failDownload("Redirect response did not include a Location header");
        return;
      }
      if (redirectCount > 10) {
        failDownload("Too many redirects");
        return;
      }
      console.log(`  [download] Following redirect for ${filename}`);
      job.speed = "Following redirect";
      downloadState = summarizeModelDownloads();
      request.removeAllListeners("error");
      request.destroy();
      response.resume();
      fileStream.close();
      try { fs.unlinkSync(tempPath); } catch (_) {}
      startModelDownload(redirectUrl, filename, targetDir, kind, redirectCount + 1, id);
      return;
    }

    // A server that ignores our Range and sends the whole file is not an error;
    // it just means this transfer must start from zero rather than append.
    const isPartialResponse = response.statusCode === 206 && resumeFrom > 0;
    if (response.statusCode === 200 && resumeFrom > 0) {
      // The server ignored our Range and is sending the whole file. The stream was
      // opened in append mode, so the partial has to go or the file would contain
      // its first half twice. Nothing has been written yet at this point.
      console.log(`  [download] ${filename}: the server ignored the resume request, starting over`);
      try { fs.truncateSync(tempPath, 0); } catch (_) {}
    }
    if (response.statusCode !== 200 && !isPartialResponse) {
      failDownload(describeDownloadHttpError(response.statusCode, url, response.headers));
      return;
    }

    // Content-Length describes the bytes that follow: the remainder on a 206, and
    // the whole file on a 200. The job reports the whole file either way, because
    // that is what the person watching wants and what the bar is drawn against.
    const responseBytes = parseInt(response.headers["content-length"], 10) || 0;
    const alreadyOnDisk = isPartialResponse ? resumeFrom : 0;
    const totalBytes = isPartialResponse
      ? (responseBytes > 0 ? alreadyOnDisk + responseBytes : 0)
      : responseBytes;
    job.totalBytes = totalBytes;
    job.resumedBytes = alreadyOnDisk;
    let downloadedBytes = alreadyOnDisk;
    let startTime = Date.now();
    let lastTime = startTime;
    let lastDownloaded = 0;

    response.on("data", (chunk) => {
      downloadedBytes += chunk.length;
      job.downloadedBytes = downloadedBytes;
      fileStream.write(chunk);

      const now = Date.now();
      const elapsed = (now - lastTime) / 1000;
      if (elapsed >= 0.5) {
        const chunkSpeed = (downloadedBytes - lastDownloaded) / elapsed; // bytes/sec
        lastDownloaded = downloadedBytes;
        lastTime = now;

        const speedMb = (chunkSpeed / (1024 * 1024)).toFixed(1);
        job.speed = `${speedMb} MB/s`;

        if (totalBytes > 0) {
          job.progress = Math.round((downloadedBytes / totalBytes) * 100);
          const remainingBytes = totalBytes - downloadedBytes;
          job.eta = Math.round(remainingBytes / Math.max(1, chunkSpeed));
        } else {
          job.progress = -1;
          job.eta = -1;
        }
        downloadState = summarizeModelDownloads();
      }
    });

    response.on("aborted", () => {
      // The transfer stopped mid-flight — the connection died, or the machine went
      // to sleep. Nothing is wrong with the bytes already on disk, so the message
      // says what happened and that a retry keeps them. It also names the file:
      // for a model that arrives as a set, the model's own file is the *last* one,
      // so the companion failures come first and used to read as if the model
      // itself had broken. And "Delete and retry" was simply wrong advice — the
      // file is already gone, and the partial is kept on purpose.
      failDownload(
        `The connection dropped while downloading ${filename} at ${job.progress > 0 ? `${job.progress}%` : "the start"} ` +
        `(${formatBytes(downloadedBytes)}${totalBytes > 0 ? ` of ${formatBytes(totalBytes)}` : ""}). Nothing is wrong with ` +
        `what arrived — click Download again and it carries on.`
      );
    });

    response.on("error", (err) => {
      failDownload(`Download stream failed before ${filename} finished. Delete and retry the model download.`, err);
    });

    response.on("end", () => {
      if (downloadFinalized) return;
      if (totalBytes > 0 && downloadedBytes !== totalBytes) {
        failDownload(`Download incomplete for ${filename}: received ${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)}. Delete and retry the model download.`);
        return;
      }

      fileStream.end(() => {
        try {
          if (totalBytes > 0) {
            const writtenBytes = fs.statSync(tempPath).size;
            if (writtenBytes !== totalBytes) {
              failDownload(`Download incomplete for ${filename}: wrote ${formatBytes(writtenBytes)} of ${formatBytes(totalBytes)}. Delete and retry the model download.`);
              return;
            }
          }
          try { fs.unlinkSync(destPath); } catch (_) {}
          fs.renameSync(tempPath, destPath);

          if (destPath.toLowerCase().endsWith(".zip")) {
            try {
              const { spawnSync } = require("child_process");
              // An argument array, never a shell. The old form interpolated
              // destPath into a command string, and execSync with a string
              // always goes through /bin/sh — so a filename carrying a quote or
              // $(...) became a command. Nothing can reach it today only
              // because every caller happens to check the extension first.
              const unzipResult = spawnSync(
                "unzip",
                ["-o", destPath, "-d", path.dirname(destPath)],
                { stdio: "ignore" }
              );
              if (unzipResult.error) throw unzipResult.error;
              fs.unlinkSync(destPath);
            } catch(err) {
              console.error("Failed to unzip", err);
            }
          }

          downloadFinalized = true;
          job.active = false;
          job.progress = 100;
          job.downloadedBytes = downloadedBytes;
          job.error = null;
          job.speed = "Complete";
          activeModelDownloads.set(id, job);
          downloadState = summarizeModelDownloads();
          console.log(`  [download] Completed download of ${filename}`);
        } catch (err) {
          failDownload(`Could not finalize ${filename}: ${err.message}`);
        }
      });
    });
  });

  request.on("error", (err) => {
    failDownload(err.message, err);
  });
  // Keep the SAME object in the map, with the handles the cancel path needs.
  //
  // This used to be `{ ...job, request, fileStream, destPath, tempPath }`: a copy in
  // the map while the data handler kept updating the original reference. The result
  // was a download that ran to completion reporting 0 bytes and 0% — "Preparing"
  // for the whole transfer, then straight to done. The handles must be attached to
  // the live object rather than a snapshot of it, because Stop reads them back off
  // whatever the map holds.
  job.request = request;
  job.fileStream = fileStream;
  job.destPath = destPath;
  job.tempPath = tempPath;
  activeModelDownloads.set(id, job);
  downloadState = summarizeModelDownloads();
  return { id, filename };
}

function cancelModelDownload(filenameOrId = "") {
  const key = String(filenameOrId || "");
  let entries = Array.from(activeModelDownloads.entries()).filter(([, job]) => job.active);
  if (key) {
    entries = entries.filter(([id, job]) => id === key || job.filename === key);
  }

  if (entries.length === 0) {
    if (!downloadState.active || key) return false;
    entries = [];
  }

  if (entries.length > 0) {
    for (const [id, job] of entries) {
      if (job.request) {
        try { job.request.destroy(new Error("Download cancelled by user")); } catch (_) {}
      }
      if (job.fileStream) {
        try { job.fileStream.destroy(); } catch (_) {}
      }
      try { fs.unlinkSync(job.tempPath || `${path.join(job.kind === "text" ? LLM_MODELS : job.kind === "speech" ? SPEECH_MODELS : job.kind === "tts" ? TTS_MODELS : MODELS, job.filename)}.part`); } catch (_) {}
      job.active = false;
      job.progress = 0;
      job.speed = "Cancelled";
      job.error = "Download cancelled";
      activeModelDownloads.set(id, job);
      console.log(`  [download] Cancelled download of ${job.filename}`);
    }
    downloadState = summarizeModelDownloads();
    return true;
  }

  const filename = downloadState.filename;
  if (activeDownload) {
    if (activeDownload.process) {
      try { activeDownload.process.kill("SIGTERM"); } catch (_) {}
      setTimeout(() => { try { activeDownload?.process?.kill("SIGKILL"); } catch (_) {} }, 1000);
    } else {
      try { activeDownload.request.destroy(new Error("Download cancelled by user")); } catch (_) {}
      try { activeDownload.fileStream.destroy(); } catch (_) {}
      try { fs.unlinkSync(activeDownload.tempPath || activeDownload.destPath); } catch (_) {}
    }
  }
  activeDownload = null;
  downloadState = {
    active: false,
    filename,
    progress: 0,
    speed: "0 MB/s",
    eta: 0,
    totalBytes: 0,
    downloadedBytes: 0,
    error: "Download cancelled",
    kind: downloadState.kind || "image",
    downloads: summarizeModelDownloads().downloads || [],
  };
  console.log(`  [download] Cancelled download of ${filename}`);
  return true;
}

// ── MIME types ────────────────────────────────────────────────────────────────
const MIME = {
  ".html": "text/html", ".js": "application/javascript",
  ".css":  "text/css",  ".png": "image/png",
  ".jpg":  "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".ico":  "image/x-icon", ".json": "application/json", ".wav": "audio/wav", ".txt": "text/plain",
  ".woff2":"font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
  // pdf.js glyph data copied into the build by vite (app/dist/pdfjs/…): the
  // standard-font replacements and the packed CJK/Thai cmaps.
  ".pfb": "application/octet-stream", ".bcmap": "application/octet-stream",
};

/**
 * Models the internal-disk cache can hold, listed per folder.
 *
 * Text models are single .gguf files; image models are either a .safetensors /
 * .ckpt checkpoint or a Core ML *folder* of .mlmodelc / .mlpackage resources.
 * Both shapes are cacheable, so both have to be offered to the user — an image
 * model nobody can select is an image model that always loads off the external
 * disk, however good the cache is.
 */
function cacheableModelPaths() {
  const listed = [];
  const scans = [
    { kind: "text", label: "Text model", dir: LLM_MODELS, allowDirectories: false },
    { kind: "image", label: "Image model", dir: MODELS, allowDirectories: true },
  ];
  for (const scan of scans) {
    let entries = [];
    try {
      entries = fs.readdirSync(scan.dir);
    } catch {
      continue;
    }
    for (const filename of entries) {
      const fullPath = path.join(scan.dir, filename);
      if (!pathInside(fullPath, scan.dir)) continue;
      let stat = null;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        // Only the image folder accepts a folder, and only when it really holds
        // Core ML resources — a half-downloaded import must not be offered.
        if (scan.allowDirectories && isModelFile(filename)) {
          listed.push({ kind: scan.kind, label: scan.label, name: filename, path: fullPath });
        }
        continue;
      }
      if (stat.isFile() && /\.(safetensors|ckpt|gguf)$/i.test(filename)) {
        listed.push({ kind: scan.kind, label: scan.label, name: filename, path: fullPath });
      }
    }
  }
  return listed;
}

function isModelFile(filename) {
  const lower = String(filename || "").toLowerCase();
  if (lower.endsWith(".safetensors") || lower.endsWith(".gguf") || lower.endsWith(".ckpt") || lower.endsWith(".coreml") || lower.endsWith(".coreml.zip")) {
    return true;
  }
  const fullPath = path.join(MODELS, filename);
  try {
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
      const files = fs.readdirSync(fullPath).map(f => f.toLowerCase());
      const hasTextEncoder = files.includes("text_encoder.mlpackage") || 
                             files.includes("text_encoder.mlmodelc") ||
                             files.includes("textencoder.mlpackage") || 
                             files.includes("textencoder.mlmodelc");
      
      const hasUnet = files.includes("unet.mlpackage") || 
                      files.includes("unet.mlmodelc");
                      
      if (hasTextEncoder && hasUnet) return true;
      
      const checkSubdirs = ["split_einsum/packages", "split_einsum/compiled", "original/packages", "original/compiled", "split_einsum", "original"];
      for (const subdir of checkSubdirs) {
        const subPath = path.join(fullPath, subdir);
        if (fs.existsSync(subPath)) {
          const subFiles = fs.readdirSync(subPath).map(f => f.toLowerCase());
          const subTextEncoder = subFiles.includes("text_encoder.mlpackage") || 
                                 subFiles.includes("text_encoder.mlmodelc") ||
                                 subFiles.includes("textencoder.mlpackage") || 
                                 subFiles.includes("textencoder.mlmodelc");
          const subUnet = subFiles.includes("unet.mlpackage") || 
                          subFiles.includes("unet.mlmodelc");
          if (subTextEncoder && subUnet) return true;
        }
      }
    }
  } catch (_) {}
  return false;
}

// ── Multi-file model sets ────────────────────────────────────────────────────
//
// Z-Image, Qwen-Image and FLUX were the three models worth having on a 16 GB Mac,
// and all three were unreachable: the backend was started with `--model` only, and
// these are not single checkpoints. They are a diffusion model plus a VAE plus a
// text encoder, and stable-diffusion.cpp wants each of them named:
//
//   --diffusion-model <unet>  --vae <ae>  --llm <text encoder>
//
// So a "model set" is three files, and the loader has to launch them as a set. The
// detection lives here, before getModelLoadIssue, because that guard must refuse a
// half-loaded set for the same reason it refuses an unet component: it would fail
// deep inside the engine with nothing the user can act on.
//
// The bytes are content-matched, not filename-matched where it matters: an `ae.sft`
// is a raw 32 MB VAE paste (not safetensors), while `ae.safetensors` is a real one,
// and passing the wrong kind to --vae is a silent, confusing failure.

/** Extensions a diffusion model may arrive in. `.sft` is FLUX's raw VAE paste. */
const MODEL_SET_VAE_EXTENSIONS = [".sft", ".safetensors", ".ckpt"];
const MODEL_SET_TEXT_ENCODER_EXTENSIONS = [".gguf", ".safetensors"];

/**
 * The architecture a filename belongs to, from the same rules the sampler uses, so
 * a set is launched with the family's own steps/CFG instead of SD 1.5's.
 */
function modelSetArchitecture(filename) {
  const family = detectModelFamily(filename);
  if (family === "z-image-turbo" || family === "z-image") return "z-image";
  if (family === "qwen-image") return "qwen-image";
  if (family === "flux") return "flux";
  return "";
}

/**
 * Which file in a list is the VAE for this architecture.
 *
 * Deliberately strict. `ae.sft` is the FLUX VAE; `vae.safetensors` is what Z-Image
 * and Qwen ship. A file called `flux-vae.safetensors` is a name we do not recognise,
 * and guessing is how a user gets a black image and no explanation.
 */
function findVaeFile(filenames, architecture) {
  const candidates = filenames.filter((name) => {
    const lower = name.toLowerCase();
    return MODEL_SET_VAE_EXTENSIONS.some((ext) => lower.endsWith(ext))
      && (lower === "ae.sft" || /(^|[-_.])vae[-_.]|^vae/.test(lower) || lower.startsWith("ae."));
  });
  if (candidates.length === 0) return "";
  // Prefer an exact, known name over a fuzzy one.
  const exact = candidates.find((n) => /^(ae\.sft|vae\.safetensors|vae\.sft)$/i.test(n));
  return exact || candidates[0];
}

/**
 * Which file is the text encoder.
 *
 * Z-Image Turbo runs on a Qwen3-4B instruct GGUF; FLUX on a T5 XXL GGUF. Both are
 * LLM encoders in llama.cpp format, which is why the flag is `--llm`. A `.safetensors`
 * text encoder (the diffusers `text_encoder/` component) is the wrong shape for
 * --llm, which reads a GGUF, so it only qualifies when nothing else does and the
 * caller says which architecture expects it.
 */
// Names that read as a text encoder rather than a chat model. Used to widen the
// search into app/llm-models/ without dragging a chat weight file along with it.
/**
 * Which encoder a given architecture wants, when several encoders are present.
 *
 * A Qwen2.5 chat model sitting next to a Z-Image set must not be chosen over the
 * Qwen3-4B the architecture needs; size alone cannot tell them apart.
 */
function preferredEncoderRe(architecture) {
  if (architecture === "z-image") return /qwen3|qwen_?3/i;
  if (architecture === "flux") return /t5|umt5/i;
  return null;
}

function findTextEncoderFile(filenames, architecture) {
  // `filenames` may include names discovered in app/llm-models/ as well as the
  // selected file's own folder — see textEncoderCandidates. Size lookups go
  // through pathForModelFile, which knows both directories.
  const ggufs = filenames.filter((name) => name.toLowerCase().endsWith(".gguf"));
  if (ggufs.length === 0) return "";
  const encoderish = ggufs.filter((name) => {
    const lower = name.toLowerCase();
    return /qwen3|qwen2\.5|qwen_?3|umt5|t5|llm|text[-_]?encoder|instruct/.test(lower);
  });
  let pool = encoderish.length > 0 ? encoderish : ggufs;
  const preferred = preferredEncoderRe(architecture);
  if (preferred) {
    const matches = pool.filter((name) => preferred.test(name));
    // Only narrow when the preference still leaves something to choose from.
    if (matches.length > 0) pool = matches;
  }
  // Smallest wins: the text encoder is the small half of these sets, and the
  // unet GGUF in the same folder is the largest file there.
  return pool
    .map((name) => ({ name, size: getPathSize(pathForModelFile(name)) }))
    .sort((a, b) => a.size - b.size)[0].name;
}

/**
 * The full path of a model file, wherever it lives.
 *
 * A text encoder is a llama.cpp GGUF, and this app keeps GGUFs made for the *Text*
 * workspace in `app/llm-models/`. A user who downloaded a Qwen3 encoder from the
 * Text tab therefore has a perfectly good encoder that `app/models/` does not
 * contain — and the Z-Image row told them to "put a Qwen3-4B text encoder .gguf in
 * app/models/ next to it" while that file already existed one folder away.
 *
 * The diffusion model and the VAE must stay together (the backend is launched with
 * their paths), so only the encoder is looked up in both places. Ambiguity is
 * resolved towards `app/models/`: the folder the message names is the one that
 * wins, so a loader never silently picks a different file from the one the UI
 * reports.
 */
function pathForModelFile(name) {
  const inModels = path.join(MODELS, name);
  if (fs.existsSync(inModels)) return inModels;
  const inLlm = path.join(LLM_MODELS, name);
  if (fs.existsSync(inLlm)) return inLlm;
  return inModels;
}

/**
 * GGUF names in app/models/ plus app/llm-models/, deduplicated, models/ first.
 *
 * Only files that look like a text encoder are taken from app/llm-models/. That
 * folder is full of chat models, and `findTextEncoderFile` falls back to *any*
 * gguf when nothing matches — fine inside app/models/, where the only GGUFs belong
 * to sets, but wrong here: without this filter the first chat model a user
 * installed would be handed to llama.cpp as Z-Image's text encoder and the
 * generation would fail for a reason nobody could see.
 */
function textEncoderCandidates(others, architecture) {
  const seen = new Set(others.map((name) => String(name)));
  // Only the exact family the architecture asks for, and only when we know which
  // that is. A generic word like "instruct" appears in the filename of every chat
  // model ever published, so a looser rule picks Llama-3.2-8B-Instruct as
  // Z-Image's text encoder — measured, not imagined.
  const wanted = preferredEncoderRe(architecture);
  if (!wanted) return [...others];
  let llmNames = [];
  try {
    llmNames = fs.readdirSync(LLM_MODELS)
      .filter((name) => name.toLowerCase().endsWith(".gguf") && wanted.test(name));
  } catch (_) {
    llmNames = [];
  }
  return [...others, ...llmNames.filter((name) => !seen.has(name))];
}

/**
 * Describe the model set a chosen file belongs to, or null if it is a single file.
 *
 * Files are expected in `app/models/`. A user who drops `z_image_turbo.safetensors`,
 * `vae.safetensors` and `Qwen3-4B-Instruct-2507-Q4_K_M.gguf` there gets one entry;
 * a user with only the diffusion file gets an honest explanation of what is missing
 * rather than a backend that dies at startup.
 *
 * @returns {null | {architecture, diffusionModel, vae, textEncoder, missing: string[]}}
 */
/**
 * GGUFs already sitting where an encoder was asked for.
 *
 * So the refusal can distinguish "you have not downloaded it" from "it is here and
 * I do not recognise it as an encoder" — two different problems that used to get
 * the same sentence.
 */
function describePresentGgufs(exclude = []) {
  const skip = new Set(exclude.map((name) => String(name)));
  const names = new Set();
  for (const dir of [MODELS, LLM_MODELS]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        // The diffusion file itself is a .gguf sitting in the same folder; naming
        // it back as an unrecognised encoder is noise dressed as a hint.
        if (!name.toLowerCase().endsWith(".gguf") || skip.has(name)) continue;
        names.add(name);
      }
    } catch (_) {}
  }
  return [...names];
}

function resolveModelSet(modelPath) {
  const filename = path.basename(String(modelPath || ""));
  if (!filename) return null;
  const architecture = modelSetArchitecture(filename);
  if (!architecture) return null;
  // Already a directory of a complete Core ML bundle? Not our business.
  if (!/[.](safetensors|gguf|ckpt|sft)$/i.test(filename)) return null;

  let entries = [];
  try {
    entries = fs.readdirSync(MODELS).filter((name) => {
      const full = path.join(MODELS, name);
      try {
        return fs.statSync(full).isFile();
      } catch (_) {
        return false;
      }
    });
  } catch (_) {
    entries = [];
  }

  // The diffusion half: the selected file itself, plus any unet in its family.
  const diffusionModel = filename;
  const others = entries.filter((name) => name !== filename);

  // The VAE and the encoder are picked from the *other* files, never from the
  // selected one, so a vae chosen by mistake is reported as a missing diffusion
  // model rather than silently launched as one.
  const vae = findVaeFile(others, architecture);
  const textEncoder = findTextEncoderFile(textEncoderCandidates(others, architecture), architecture);

  const missing = [];
  if (!vae) {
    missing.push(architecture === "flux"
      ? "a VAE named ae.sft"
      : "a VAE named vae.safetensors");
  }
  if (!textEncoder) {
    missing.push(architecture === "z-image"
      ? "a Qwen3-4B text encoder .gguf"
      : architecture === "flux"
        ? "a T5 XXL text encoder .gguf"
        : "a text encoder .gguf");
  }

  return {
    architecture,
    diffusionModel,
    vae,
    textEncoder,
    // Where that encoder actually is. Empty when there is none.
    textEncoderPath: textEncoder ? pathForModelFile(textEncoder) : "",
    // "app/llm-models" when the encoder was found there, so the UI can say so
    // instead of repeating "put it in app/models" about a file that exists.
    textEncoderFolder: textEncoder
      ? (path.dirname(pathForModelFile(textEncoder)) === path.resolve(LLM_MODELS) ? "llm-models" : "models")
      : "",
    missing,
    // The one question every caller asks. Computed here so nobody has to remember
    // that "complete" means an empty `missing` list — reading a `.complete` that
    // was never set is silently false, which is how the set row lost its size.
    complete: missing.length === 0,
    // The whole set is what must fit in memory, not the diffusion file alone.
    totalBytes: [diffusionModel, vae, textEncoder]
      .filter(Boolean)
      .reduce((sum, name) => sum + getPathSize(path.join(MODELS, name)), 0),
  };
}

/**
 * Files that only ever exist as a component: the VAE of a set, and the standalone
 * 32 MB VAE paste Flux ships. Deliberately narrow — a name-based rule that is too
 * eager would refuse a legitimate checkpoint whose author called it "vae-ish".
 */
function isModelComponentFile(filename) {
  const lower = path.basename(String(filename || "")).toLowerCase();
  return /^(vae|ae)([-_.][a-z0-9_-]+)?[.](safetensors|sft|ckpt)$/.test(lower);
}

/**
 * "This file is a part of a model, not a model."
 *
 * Two families qualify: the diffusion half (Z-Image and friends, via
 * isModelSetMember) and the VAE. A VAE is not a diffusion model, so it was not
 * covered — and after downloading a Z-Image set the image tab listed
 * `ae.safetensors` as its own model, which the loader then refused. Listing three
 * files as three models is the same mistake in a different place.
 */
function isModelPart(filename) {
  const name = path.basename(String(filename || ""));
  // The diffusion model of a set IS the row. Without this first line it matches
  // isModelSetMember and gets folded away, which would hide the only loadable file
  // in the folder — the opposite of the bug this function exists to fix.
  const own = resolveModelSet(name);
  if (own && own.diffusionModel === name) return false;
  if (isModelComponentFile(name)) return true;
  if (!name.toLowerCase().endsWith(".gguf")) return false;

  // The text encoder of a set, which is a gguf like any other. It is recognised by
  // asking the resolver about each diffusion model in the folder: if that model's
  // chosen encoder is this file, then this file is a part, not a model.
  try {
    const siblings = fs.readdirSync(MODELS);
    for (const sibling of siblings) {
      if (sibling === name) continue;
      if (!modelSetArchitecture(sibling)) continue;
      const set = resolveModelSet(sibling);
      if (set && set.textEncoder === name) return true;
    }
  } catch (_) {}
  return false;
}

/** True when this file is one half of a multi-file model. */
function isModelSetMember(filename) {
  return Boolean(modelSetArchitecture(path.basename(String(filename || ""))));
}

function getModelLoadIssue(modelPath) {
  const filename = path.basename(modelPath || "");
  const lower = filename.toLowerCase();
  const ext = path.extname(lower);
  if (!modelPath || !fs.existsSync(modelPath)) {
    return `Model file not found: ${filename || "unknown model"}`;
  }

  // A component of a multi-file model is never a standalone checkpoint, whatever
  // its size. `vae.safetensors` is 330 MB, comfortably over the "too small" floor,
  // so it used to be accepted and launched with `--model` — the engine then failed
  // in a way that named the VAE, not the mistake. These files exist to be named by
  // --vae or --llm, so they cannot be the thing --model points at.
  if (isModelComponentFile(filename)) {
    return `${filename} is one component of a multi-file model, not a complete checkpoint. It is loaded automatically as part of its set — pick the diffusion model (the largest file) in AI Library instead.`;
  }

  const size = getPathSize(modelPath);
  if (size < 128 * 1024 * 1024) {
    return `${filename} is too small to be a complete image model (${formatBytes(size)}). Delete it and download/import it again.`;
  }

  // Architectures whose weights are only the diffusion half. They load with
  // --diffusion-model plus a VAE and a text encoder, never with --model, and this
  // app starts the backend with --model only — so a file like this is accepted by
  // the picker and then fails deep inside the engine with something nobody can act
  // on. The check used to be limited to .gguf, which let exactly the tempting
  // case through: Z-Image ships .safetensors, and the format the app advertises.
  const isDiffusionOnlyArchitecture =
    lower.includes("z_image") ||
    lower.includes("z-image") ||
    lower.includes("zimage") ||
    lower.includes("qwen") ||
    lower.includes("hidream") ||
    lower.includes("hunyuan") ||
    lower.includes("wan") ||
    lower.includes("flux");

  if (ext === ".gguf" || isDiffusionOnlyArchitecture) {
    const knownDiffusionOnlyGguf =
      lower === "stable-diffusion-xl-base-1.0-q4_0.gguf" ||
      lower.includes("stable-diffusion-xl-base-1.0");
    const requiresSeparateComponents =
      knownDiffusionOnlyGguf || isDiffusionOnlyArchitecture;

    if (requiresSeparateComponents) {
      if (knownDiffusionOnlyGguf) {
        return `${filename} is not supported as a one-click model in this app. This SDXL GGUF is a diffusion-only component and needs matching VAE/text encoder files instead of being loaded with --model. Use one of the recommended Safetensors SDXL/SD 1.5 checkpoints, or import a complete single-file GGUF checkpoint.`;
      }
      // Z-Image, Qwen and Flux *can* load now — but only as a complete set. A set
      // missing its VAE or text encoder is still refused here, and the message says
      // exactly which file to add, because "unsupported model" was never actionable.
      const set = resolveModelSet(modelPath);
      if (set && set.missing.length === 0) return null;
      const architectureLabel =
        set?.architecture === "z-image" ? "Z-Image"
          : set?.architecture === "qwen-image" ? "Qwen-Image"
            : set?.architecture === "flux" ? "Flux"
              : "multi-file";
      // Say which folder, and say what is actually there.
      //
      // The advice used to be "put it in app/models/" unconditionally, which is
      // wrong twice over: a text encoder is a llama.cpp GGUF and this app already
      // keeps those in app/llm-models/ for the Text workspace, and a file that is
      // present but unrecognised needs a different sentence again — "add it" to
      // somebody who just added it reads as the app being broken.
      let missing = "";
      if (set && set.missing.length > 0) {
        const present = describePresentGgufs([
          set.diffusionModel,
          set.vae,
          set.textEncoder,
        ].filter(Boolean));
        missing = ` Put ${set.missing.join(" and ")} in app/models/ next to it.`;
        if (present.length > 0) {
          missing += ` Already there but not recognised as an encoder: ${present.join(", ")}.`;
        }
      } else {
        missing = " These load as a set: the diffusion model plus a VAE and a text encoder, all in app/models/ (a text encoder may also live in app/llm-models/).";
      }
      return `${filename} needs its companion files before it can run. It is the diffusion half of a ${architectureLabel} model, which loads with --diffusion-model plus a separate VAE and text encoder.${missing}`;
    }
  }

  return null;
}

function describeBackendError(rawError, modelPath) {
  const raw = String(rawError || "").trim();
  const filename = path.basename(modelPath || "");
  const lower = filename.toLowerCase();

  if (raw.includes("read tensor data failed") || raw.includes("load tensors from file failed")) {
    return `${raw}\n\n${filename || "The selected model"} is present but appears incomplete or corrupted. Delete it from Local Models and download/import it again.`;
  }

  if (!raw.includes("new_sd_ctx_t failed")) return raw;

  if (lower.endsWith(".gguf")) {
    if (lower === "stable-diffusion-xl-base-1.0-q4_0.gguf" || lower.includes("stable-diffusion-xl-base-1.0")) {
      return `${raw}\n\n${filename} is not supported as a one-click model in this app. This SDXL GGUF is a diffusion-only component and needs matching VAE/text encoder files instead of being loaded with --model. Use one of the recommended Safetensors SDXL/SD 1.5 checkpoints, or import a complete single-file GGUF checkpoint.`;
    }
    return `${raw}\n\n${filename} could not be loaded as a single checkpoint. Some GGUF files are only the diffusion part of a larger workflow and need separate VAE/text encoder files. Try a recommended SD 1.5/SDXL model, or re-download/import the file if this is meant to be a single-file SD/SDXL GGUF.`;
  }

  return `${raw}\n\nThe backend could not create the model context. Common causes are a corrupt/incomplete model file, unsupported checkpoint type, or not enough free RAM/VRAM. Delete and re-download the model, then try CPU or Vulkan mode at 512x512.`;
}

function describeLinuxRuntimeLinkerError(rawError) {
  const raw = String(rawError || "").trim();
  const lower = raw.toLowerCase();
  if (osPlatform !== "linux") return null;
  if (!lower.includes("glibc") && !lower.includes("libstdc++") && !lower.includes("libc.so.6")) return null;

  const needsGlibc = raw.match(/GLIBC_([0-9.]+)/)?.[1];
  const needsGlibcxx = raw.match(/GLIBCXX_([0-9.]+)/)?.[1];
  const requirements = [];
  if (needsGlibc) requirements.push(`glibc ${needsGlibc}+`);
  if (needsGlibcxx) requirements.push(`GLIBCXX_${needsGlibcxx}+`);
  const requirementText = requirements.length ? requirements.join(" and ") : "newer glibc/libstdc++ runtime libraries";

  return `${raw}\n\nThe selected model is not the problem. The Linux backend binary cannot start because this OS is missing ${requirementText}. The bundled Linux backends are built for Ubuntu 24.04-era systems. Use Ubuntu 24.04+, Fedora 40+, another glibc 2.38+ distro, or build stable-diffusion.cpp from source on this machine.`;
}

function describeBackendExitCode(code, backendPath) {
  const numericCode = Number(code);
  if (osPlatform === "win32" && numericCode === 3221225781) {
    const backendName = path.basename(backendPath || BACKEND_PATH || "backend");
    const lowerBackend = backendName.toLowerCase();
    const isVulkan = lowerBackend.includes("vulkan");
    const isCuda = lowerBackend.includes("cuda");
    const likelyMissing = isVulkan
      ? "the Vulkan runtime/driver DLL, such as vulkan-1.dll"
      : isCuda
        ? "a CUDA runtime DLL or NVIDIA driver component"
        : "a required backend DLL";
    const driverHint = isVulkan
      ? "Install or update the GPU vendor driver with Vulkan support, then run setup again so the Vulkan backend folder is repaired."
      : isCuda
        ? "Install or update the NVIDIA driver, then run setup again so the CUDA backend folder is repaired."
        : "Update the GPU driver, then run setup again so the backend folder is repaired.";

    return `exited with code ${code} (0xC0000135: required DLL not found).\n\nWindows could not start ${backendName} because ${likelyMissing} is missing or not loadable. ${driverHint}\n\nIf you are using an AMD/Intel GPU, update the AMD/Intel graphics driver first. If the GPU is too old for the current Vulkan backend, switch the backend to CPU.`;
  }

  return `exited with code ${code}`;
}

function getModelInfo(filename) {
  const safeFilename = path.basename(filename || "");
  const fullPath = path.join(MODELS, safeFilename);
  const stats = fs.statSync(fullPath);
  
  if (stats.isDirectory()) {
    const dirSize = getPathSize(fullPath);
    return {
      filename: safeFilename,
      sizeBytes: dirSize,
      size: formatBytes(dirSize),
      format: "CoreML",
    };
  }

  return {
    filename: safeFilename,
    sizeBytes: stats.size,
    size: formatBytes(stats.size),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    let bytes = 0;
    req.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > MAX_JSON_BODY_BYTES) {
        reject(new Error(`Request body is too large. Limit is ${Math.round(MAX_JSON_BODY_BYTES / (1024 * 1024))} MB.`));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on("end",  () => { try { resolve(JSON.parse(data || "{}")); } catch(e) { reject(new Error("Invalid JSON request body")); } });
    req.on("error", reject);
  });
}

// Storage routes take absolute paths straight from the request body, and there
// are 71 of them. Measured before this gate:
//
//   POST /api/storage/lifecycle/plan   {"rootPath":"/etc"}
//     → 200, an inventory of 238 files and 1,437,305 bytes
//   POST /api/storage/archive/request  {"sourcePath":"/etc/passwd"}
//     → 200, the file read and its sha256 returned
//
// Nothing was gated at all. Until the CORS fix earlier any page the user
// visited could have asked for that; now it takes the app's own origin, but the
// rule this app runs on is that confinement comes first. One check here covers
// every route, because every one of them reads its body through this function.
const STORAGE_PATH_FIELDS = [
  "rootPath",
  "sourcePath",
  "destinationPath",
  "sourceArchivePath",
  "path",
  "defaultLocation",
];

function storageAllowedRoots() {
  const roots = [ROOT, os.tmpdir()];
  try {
    const policy = (readRuntimeDependencyCatalog() || {}).storagePolicy || {};
    const external = expandRuntimeHomePath(policy.externalVolumeRoot || "");
    if (external) roots.push(external);
  } catch (_) {}
  return roots.filter(Boolean).map((entry) => path.resolve(entry));
}

function storagePathViolation(body) {
  if (!body || typeof body !== "object") return null;
  const roots = storageAllowedRoots();
  for (const field of STORAGE_PATH_FIELDS) {
    const value = body[field];
    if (typeof value !== "string" || !value.trim()) continue;
    // A relative value is resolved against the route's own base by the route.
    if (!value.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(value)) continue;
    const resolved = path.resolve(value);
    const inside = roots.some(
      (root) => resolved === root || resolved.startsWith(root + path.sep)
    );
    if (!inside) return { field, value, roots };
  }
  return null;
}

async function readJsonBody(req, res) {
  try {
    return await readBody(req);
  } catch (err) {
    json(res, err.message.includes("too large") ? 413 : 400, { ok: false, error: err.message });
    return null;
  }
}

function safeOutputName(value) {
  return String(value || "")
    .replace(/[^a-z0-9._-]/gi, "_")
    .replace(/_+/g, "_")
    .slice(0, 120);
}

function sanitizeChatMessageForStorage(message) {
  if (!message || typeof message !== "object") return null;
  const role = String(message.role || "").trim();
  if (!["system", "user", "assistant"].includes(role)) return null;
  let content = message.content;
  if (Array.isArray(content)) {
    content = content.map((item) => {
      if (!item || typeof item !== "object") return item;
      if (item.type === "image_url") {
        return { type: "text", text: "[Attached image omitted from saved chat history]" };
      }
      return item;
    });
  } else if (typeof content !== "string") {
    content = content === undefined || content === null ? "" : String(content);
  }
  return {
    ...message,
    role,
    content,
  };
}

function sanitizeChatConversationForStorage(conversation = {}) {
  const now = Date.now();
  const id = safeOutputName(conversation.id || `chat_${now}`) || `chat_${now}`;
  const messages = Array.isArray(conversation.messages)
    ? conversation.messages.map(sanitizeChatMessageForStorage).filter(Boolean)
    : [];
  const timestamp = Number(conversation.timestamp) || now;
  return {
    id,
    title: String(conversation.title || "Chat Session").slice(0, 160),
    model: String(conversation.model || ""),
    messages,
    timestamp,
    projectId: conversation.projectId ? String(conversation.projectId).slice(0, 160) : null,
    assistantMode: conversation.assistantMode === "work" ? "work" : "chat",
    createdAt: conversation.createdAt || new Date(timestamp).toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function getChatConversationPath(id) {
  const safeId = safeOutputName(id);
  if (!safeId) throw clientError("A chat id is required.");
  const filePath = path.join(CHAT_HISTORY, `${safeId}.json`);
  if (!pathInside(filePath, CHAT_HISTORY)) {
    throw clientError("Invalid chat id.");
  }
  return filePath;
}

function saveChatConversation(conversation = {}) {
  const saved = sanitizeChatConversationForStorage(conversation);
  const filePath = getChatConversationPath(saved.id);
  fs.writeFileSync(filePath, JSON.stringify(saved, null, 2), "utf8");
  return saved;
}

function listChatConversations() {
  try {
    return fs.readdirSync(CHAT_HISTORY)
      .filter((file) => file.toLowerCase().endsWith(".json"))
      .map((file) => {
        try {
          const filePath = path.join(CHAT_HISTORY, file);
          if (!pathInside(filePath, CHAT_HISTORY)) return null;
          const conversation = JSON.parse(fs.readFileSync(filePath, "utf8"));
          const stat = fs.statSync(filePath);
          return {
            ...conversation,
            filename: file,
            modifiedAt: stat.mtime.toISOString(),
            sizeBytes: stat.size,
            size: formatBytes(stat.size),
          };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
  } catch (_) {
    return [];
  }
}

function deleteChatConversation(id) {
  const filePath = getChatConversationPath(id);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    return true;
  }
  return false;
}

function saveGeneratedOutput(imageDataUrl, metadata = {}) {
  const match = String(imageDataUrl || "").match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,(.+)$/);
  if (!match) {
    throw clientError("Expected a real base64 PNG, JPEG, or WebP image data URL");
  }

  const mime = match[1];
  const extByMime = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
  };
  const ext = extByMime[mime] || ".png";
  const imageBuffer = Buffer.from(match[2], "base64");
  const isPng = imageBuffer.length > 8 &&
    imageBuffer[0] === 0x89 &&
    imageBuffer[1] === 0x50 &&
    imageBuffer[2] === 0x4e &&
    imageBuffer[3] === 0x47;
  const isJpeg = imageBuffer.length > 3 &&
    imageBuffer[0] === 0xff &&
    imageBuffer[1] === 0xd8 &&
    imageBuffer[2] === 0xff;
  const isWebp = imageBuffer.length > 12 &&
    imageBuffer.toString("ascii", 0, 4) === "RIFF" &&
    imageBuffer.toString("ascii", 8, 12) === "WEBP";
  if ((mime === "image/png" && !isPng) ||
      ((mime === "image/jpeg" || mime === "image/jpg") && !isJpeg) ||
      (mime === "image/webp" && !isWebp)) {
    throw new Error("Generated image payload did not match its declared image format.");
  }
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, "-");
  const seed = metadata.seed !== undefined && metadata.seed !== null ? `-${safeOutputName(metadata.seed)}` : "";
  const baseName = `output-${stamp}${seed}`;
  const imageFilename = `${baseName}${ext}`;
  const metadataFilename = `${baseName}.json`;
  const imagePath = path.join(OUTPUTS, imageFilename);
  const metadataPath = path.join(OUTPUTS, metadataFilename);

  fs.writeFileSync(imagePath, imageBuffer);
  const savedMetadata = {
    ...metadata,
    createdAt,
    image: imageFilename,
    metadata: metadataFilename,
  };
  fs.writeFileSync(metadataPath, JSON.stringify(savedMetadata, null, 2), "utf8");
  console.log(`  [api] Saved generated output: ${imageFilename}`);
    // LUKE_AI_GENERATED_IMAGE_ASSET_REGISTRATION_V1
  try {
    const savedOutput =
      savedMetadata;

    const existingPath =
      savedOutput?.path ||
      savedOutput?.outputPath ||
      savedOutput?.filePath ||
      savedOutput?.absolutePath ||
      null;

    if (existingPath) {
      const registry =
        getLukeAssetRegistry();

      registry.upsertByPath({
        type:
          "image",

        existingPath,

        storageProviderId:
          savedOutput?.storageProviderId ||
          "local",

        sourcePrompt:
          metadata?.prompt ||
          metadata?.sourcePrompt ||
          null,

        sourceModel:
          metadata?.model ||
          metadata?.modelId ||
          metadata?.sourceModel ||
          null,

        project:
          metadata?.project ||
          null,

        campaign:
          metadata?.campaign ||
          null,

        metadata: {
          ...metadata,

          generatedOutput:
            savedOutput,

          registrationSource:
            "saveGeneratedOutput",
        },
      });
    }
  } catch (error) {
    console.warn(
      "[assets] Generated Image registration skipped:",
      error?.message || error
    );
  }

return savedMetadata;
}

function listGeneratedOutputs() {
  try {
    return fs.readdirSync(OUTPUTS)
      .filter(file => file.toLowerCase().endsWith(".json"))
      .map(file => {
        try {
          const metadata = JSON.parse(fs.readFileSync(path.join(OUTPUTS, file), "utf8"));
          return {
            ...metadata,
            url: `/api/output-file?filename=${encodeURIComponent(metadata.image)}`,
          };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  } catch (_) {
    return [];
  }
}

function deleteGeneratedOutputs(outputs = []) {
  const deleted = [];
  for (const output of outputs) {
    const imageFilename = path.basename(output?.image || output?.filename || "");
    const metadataFilename = path.basename(output?.metadata || "");
    if (!imageFilename && !metadataFilename) continue;

    const targets = new Set();
    if (imageFilename) targets.add(imageFilename);
    if (metadataFilename) targets.add(metadataFilename);

    if (!metadataFilename && imageFilename) {
      const stem = imageFilename.replace(/\.[^.]+$/, "");
      targets.add(`${stem}.json`);
    }

    for (const filename of targets) {
      const filePath = path.join(OUTPUTS, filename);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        deleted.push(filename);
      }
    }
  }
  return deleted;
}

function streamModelUpload(req, filename, targetDir = MODELS, mode = "image") {
  return new Promise((resolve, reject) => {
    const safeFilename = path.basename(filename || "");
    const lowerName = safeFilename.toLowerCase();
    const valid = mode === "text"
      ? lowerName.endsWith(".gguf")
      : mode === "speech"
        ? lowerName.endsWith(".bin")
        : mode === "tts"
          ? lowerName.endsWith(".json")
        : isModelFile(lowerName);
    if (!safeFilename || !valid) {
      reject(clientError(mode === "text"
        ? "Filename must end with .gguf"
        : mode === "speech"
          ? "Filename must end with .bin"
          : mode === "tts"
            ? "Filename must end with .json"
            : "Filename must end with .gguf, .safetensors, or .ckpt"));
      return;
    }

    const destPath = path.join(targetDir, safeFilename);
    const tempPath = `${destPath}.part`;
    const out = fs.createWriteStream(tempPath);
    let finished = false;

    const cleanupPartial = () => {
      if (finished) return;
      out.destroy();
      try { fs.unlinkSync(tempPath); } catch (_) {}
    };

    req.pipe(out);
    req.on("error", err => {
      cleanupPartial();
      reject(err);
    });
    req.on("aborted", () => {
      cleanupPartial();
      reject(new Error("Import cancelled by user"));
    });
    req.on("close", () => {
      if (!finished && req.aborted) {
        cleanupPartial();
      }
    });
    out.on("error", err => {
      cleanupPartial();
      reject(err);
    });
    out.on("finish", () => {
      try {
        finished = true;
        fs.renameSync(tempPath, destPath);
        console.log(`  [api] Imported model file: ${safeFilename}`);
        if (mode === "text" || mode === "speech") {
          const stats = fs.statSync(destPath);
          resolve({ filename: safeFilename, name: safeFilename, sizeBytes: stats.size, size: formatBytes(stats.size), format: mode === "speech" ? "Whisper GGML" : "GGUF" });
        } else {
          resolve(getModelInfo(safeFilename));
        }
      } catch (err) {
        try { fs.unlinkSync(tempPath); } catch (_) {}
        reject(err);
      }
    });
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(body);
}

/**
 * An error the request caused, or a part of the app that is not installed here
 * — as opposed to the server being broken.
 *
 * Every route answers `error.statusCode || 500`, so an error with no status is
 * indistinguishable from a crash. On a fresh install that turned "you have not
 * downloaded a model yet" and "you left a field out" into server faults:
 * eighteen 500s on a clean checkout, which is exactly the noise a real 500 had
 * to hide in. 400 for a request that cannot possibly work, 503 for a subsystem
 * that is not installed on this machine.
 */
function clientError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function serviceUnavailable(message) {
  return clientError(message, 503);
}

// ── HTTP Server ───────────────────────────────────────────────────────────────

// LUKE_AI_RUNTIME_DEPENDENCY_API_V2
const runtimeDependencyCatalogPath = path.join(
  ROOT,
  "app",
  "config",
  "runtime-dependencies.json"
);

function readRuntimeDependencyCatalog() {
  const raw = fs.readFileSync(
    runtimeDependencyCatalogPath,
    "utf8"
  );

  const catalog = JSON.parse(raw);

  if (
    !catalog ||
    !Array.isArray(catalog.dependencies)
  ) {
    throw new Error(
      "Runtime dependency catalog is invalid."
    );
  }

  return catalog;
}

function resolveRuntimeDependencyPath(relativePath) {
  return path.resolve(ROOT, relativePath);
}

/**
 * Which python a dependency check should ask.
 *
 * The image-to-video runtime keeps its own virtualenv, and the modules the
 * catalog lists belong to it — so that venv is asked first, and the system
 * python only stands in when the runtime has never been installed. A check can
 * name an interpreter of its own, which is how a test points this at a
 * throwaway one instead of whatever happens to be on PATH.
 */
function resolveRuntimeDependencyPython(check) {
  const explicit = String(check?.python || "").trim();
  if (explicit) return explicit;

  const venvPython =
    process.platform === "win32"
      ? path.join(ROOT, "app", "runtimes", "image-to-video", "venv", "Scripts", "python.exe")
      : path.join(ROOT, "app", "runtimes", "image-to-video", "venv", "bin", "python");

  if (fs.existsSync(venvPython)) return venvPython;

  return process.platform === "win32" ? "python" : "python3";
}

const runtimePythonProbeCache = new Map();
const RUNTIME_PYTHON_PROBE_TTL_MS = 30000;

/**
 * Is this module importable — without importing it.
 *
 * `find_spec` answers that from the finder alone. Importing torch to find out
 * whether torch is installed takes seconds and drags CUDA or Metal up with it,
 * on an endpoint the dashboard polls. Results are cached for half a minute for
 * the same reason.
 */
function probeRuntimePythonModule(pythonPath, moduleName) {
  const cacheKey = `${pythonPath}\u0000${moduleName}`;
  const cached = runtimePythonProbeCache.get(cacheKey);

  if (cached && Date.now() - cached.at < RUNTIME_PYTHON_PROBE_TTL_MS) {
    return cached.result;
  }

  const script = [
    "import importlib.util, sys",
    "try:",
    `    spec = importlib.util.find_spec(${JSON.stringify(String(moduleName))})`,
    "except Exception:",
    "    sys.exit(2)",
    "sys.exit(0 if spec else 1)",
    "",
  ].join("\n");

  let result;

  try {
    const run = spawnSync(pythonPath, ["-c", script], {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
    });

    if (run.error) {
      result = {
        status: run.error.code === "ENOENT" ? "no-python" : "probe-failed",
        ok: false,
        error: run.error.code || String(run.error.message || "python could not be run"),
      };
    } else if (run.status === 0) {
      result = { status: "ready", ok: true };
    } else if (run.status === 1) {
      result = { status: "missing", ok: false };
    } else {
      result = {
        status: "probe-failed",
        ok: false,
        error: String(run.stderr || run.stdout || `python exited with ${run.status}`).trim().slice(0, 200),
      };
    }
  } catch (error) {
    result = { status: "probe-failed", ok: false, error: String(error?.message || error) };
  }

  runtimePythonProbeCache.set(cacheKey, { at: Date.now(), result });

  return result;
}

/** This machine, in the spelling the catalog uses for `platforms`. */
const RUNTIME_DEPENDENCY_PLATFORM = `${process.platform}-${process.arch}`;

/**
 * Does this dependency apply to the machine we are actually on.
 *
 * Every entry in the shipped catalog says darwin-arm64, and the status used to
 * ignore that field entirely — so on any other machine the three required
 * entries were reported missing and the whole endpoint answered ok:false,
 * permanently, for runtimes that were never meant to exist there. A dependency
 * with no platforms listed applies everywhere.
 */
function runtimeDependencyAppliesHere(dependency) {
  const platforms = Array.isArray(dependency?.platforms)
    ? dependency.platforms.filter((entry) => typeof entry === "string" && entry.trim())
    : [];

  if (!platforms.length) return true;

  return platforms.includes(RUNTIME_DEPENDENCY_PLATFORM);
}

function inspectRuntimeDependencyCheck(check) {
  if (!check || typeof check !== "object") {
    return {
      type: String(check?.type || "unknown"),
      status: "invalid",
      ok: false,
      error: "Invalid runtime dependency check",
    };
  }

  if (
    check.type === "file" ||
    check.type === "executable"
  ) {
    const absolutePath =
      resolveRuntimeDependencyPath(check.path);

    const exists = fs.existsSync(absolutePath);
    let executable = false;

    if (exists && check.type === "executable") {
      try {
        fs.accessSync(
          absolutePath,
          fs.constants.X_OK
        );

        executable = true;
      } catch {}
    }

    const satisfied =
      check.type === "executable"
        ? exists && executable
        : exists;

    return {
      type: check.type,
      path: absolutePath,
      exists,
      executable:
        check.type === "executable"
          ? executable
          : undefined,
      // Every check carries a status now. This one used to be the only field
      // python-module had, so a client reading check.status got a real value
      // from one kind of check and undefined from the other four.
      status: satisfied ? "ready" : "missing",
      ok: satisfied,
    };
  }

  if (check.type === "directory") {
    const absolutePath =
      resolveRuntimeDependencyPath(check.path);

    const exists = fs.existsSync(absolutePath);
    let directory = false;
    let writable = false;

    if (exists) {
      try {
        directory =
          fs.statSync(absolutePath).isDirectory();

        fs.accessSync(
          absolutePath,
          fs.constants.W_OK
        );

        writable = true;
      } catch {}
    }

    const satisfied = exists && directory && writable;

    return {
      type: check.type,
      path: absolutePath,
      exists,
      directory,
      writable,
      status: satisfied ? "ready" : "missing",
      ok: satisfied,
    };
  }

  if (check.type === "python-module") {
    const moduleName = String(check.module || "").trim();

    if (!moduleName) {
      return {
        type: check.type,
        module: "",
        status: "invalid",
        ok: false,
        error: "A python-module check needs a module name.",
      };
    }

    const pythonPath = resolveRuntimeDependencyPython(check);
    const probe = probeRuntimePythonModule(pythonPath, moduleName);

    return {
      type: check.type,
      module: moduleName,
      python: pythonPath,
      status: probe.status,
      ok: probe.ok,
      ...(probe.error ? { error: probe.error } : {}),
    };
  }

  return {
    type: String(check.type || "unknown"),
    status: "unsupported",
    ok: false,
    error: "Unsupported runtime dependency check",
  };
}

function buildRuntimeDependencyStatus() {
  const catalog = readRuntimeDependencyCatalog();

  const dependencies = catalog.dependencies.map(
    (dependency) => {
      const required = dependency.required === true;
      const applicable = runtimeDependencyAppliesHere(dependency);

      // A dependency that is not for this machine is not probed. Checking
      // whether a darwin-arm64 venv exists on Linux only produces a "missing"
      // that nothing can act on, and spends a python subprocess doing it.
      const checks =
        applicable && Array.isArray(dependency.checks)
          ? dependency.checks.map(
              inspectRuntimeDependencyCheck
            )
          : [];

      const installed =
        checks.length > 0 &&
        checks.every(
          (check) => check.ok === true
        );

      return {
        id: dependency.id,
        name: dependency.name,
        category: dependency.category,
        required,
        platforms: dependency.platforms || [],
        applicable,
        installed,
        state: !applicable
          ? "not-applicable"
          : installed
            ? "ready"
            : "missing",
        checks,
        install: dependency.install || {},
      };
    }
  );

  // Only what applies here can be required of this machine. Counting a
  // darwin-arm64 runtime as "required and missing" on anything else is how the
  // endpoint came to answer ok:false on every non-Apple-Silicon install.
  const relevant = dependencies.filter(
    (dependency) => dependency.applicable
  );

  const required = relevant.filter(
    (dependency) => dependency.required
  );

  const optional = relevant.filter(
    (dependency) => !dependency.required
  );

  return {
    ok: required.every(
      (dependency) => dependency.installed
    ),
    platform: RUNTIME_DEPENDENCY_PLATFORM,
    catalogVersion: catalog.catalogVersion,
    defaultDownloadDirectory:
      catalog.defaultDownloadDirectory,
    fallbackDownloadDirectory:
      catalog.fallbackDownloadDirectory,
    summary: {
      // Still every entry in the catalog, so the dashboard's "all runtimes"
      // count keeps meaning the catalog rather than this machine.
      total: dependencies.length,
      notApplicable: dependencies.length - relevant.length,
      ready: relevant.filter(
        (dependency) => dependency.installed
      ).length,
      missing: relevant.filter(
        (dependency) => !dependency.installed
      ).length,
      requiredMissing: required.filter(
        (dependency) => !dependency.installed
      ).length,
      optionalMissing: optional.filter(
        (dependency) => !dependency.installed
      ).length,
    },
    dependencies,
  };
}


// LUKE_AI_RUNTIME_INSTALL_STATE_MACHINE_V1
const runtimeInstallStatePath = path.join(
  ROOT,
  "app",
  "runtime-state",
  "install-jobs.json"
);

const runtimeInstallTransitions = {
  queued: ["preparing", "cancelled"],
  preparing: ["downloading", "failed", "cancelled"],
  downloading: ["verifying", "failed", "cancelled"],
  verifying: ["installing", "failed", "cancelled"],
  installing: ["completed", "rolling-back", "failed"],
  "rolling-back": ["rolled-back", "failed"],
  completed: [],
  failed: ["rolling-back"],
  cancelled: [],
  "rolled-back": [],
};

function ensureRuntimeInstallStateFile() {
  fs.mkdirSync(
    path.dirname(runtimeInstallStatePath),
    {
      recursive: true,
    }
  );

  if (!fs.existsSync(runtimeInstallStatePath)) {
    fs.writeFileSync(
      runtimeInstallStatePath,
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: null,
          jobs: [],
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
  }
}

function readRuntimeInstallState() {
  ensureRuntimeInstallStateFile();

  const raw = fs.readFileSync(
    runtimeInstallStatePath,
    "utf8"
  );

  const state = JSON.parse(raw);

  if (!state || !Array.isArray(state.jobs)) {
    throw new Error(
      "Runtime install state is invalid."
    );
  }

  return state;
}

function writeRuntimeInstallState(state) {
  state.updatedAt = new Date().toISOString();

  const temporaryPath =
    `${runtimeInstallStatePath}.tmp`;

  fs.writeFileSync(
    temporaryPath,
    JSON.stringify(state, null, 2) + "\n",
    "utf8"
  );

  fs.renameSync(
    temporaryPath,
    runtimeInstallStatePath
  );
}

function createRuntimeInstallJob(
  dependencyId,
  downloadDirectory
) {
  const catalog = readRuntimeDependencyCatalog();

  const dependency = catalog.dependencies.find(
    (item) => item.id === dependencyId
  );

  if (!dependency) {
    const error = new Error(
      `Unknown runtime dependency: ${dependencyId}`
    );

    error.statusCode = 404;
    throw error;
  }

  const state = readRuntimeInstallState();

  const activeJob = state.jobs.find(
    (job) =>
      job.dependencyId === dependencyId &&
      ![
        "completed",
        "failed",
        "cancelled",
        "rolled-back",
      ].includes(job.state)
  );

  if (activeJob) {
    const error = new Error(
      `An install job is already active for ${dependencyId}`
    );

    error.statusCode = 409;
    throw error;
  }

  const now = new Date().toISOString();

  const job = {
    id:
      `runtime-${Date.now()}-` +
      Math.random().toString(16).slice(2, 10),
    dependencyId,
    state: "queued",
    progress: {
      percent: 0,
      downloadedBytes: 0,
      totalBytes: null,
      speedBytesPerSecond: 0,
    },
    downloadDirectory:
      downloadDirectory ||
      resolveRuntimeStorageDirectory({
        create: true,
        createFallback: true,
      }).selectedDirectory ||
      catalog.fallbackDownloadDirectory,
    checksum: {
      algorithm: "sha256",
      expected: null,
      actual: null,
      verified: false,
    },
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };

  state.jobs.unshift(job);

  state.jobs = state.jobs.slice(0, 100);

  writeRuntimeInstallState(state);

  return job;
}

function updateRuntimeInstallJob(
  jobId,
  nextState,
  progress = {}
) {
  const state = readRuntimeInstallState();

  const job = state.jobs.find(
    (item) => item.id === jobId
  );

  if (!job) {
    const error = new Error(
      `Runtime install job not found: ${jobId}`
    );

    error.statusCode = 404;
    throw error;
  }

  if (
    nextState &&
    nextState !== job.state
  ) {
    const allowed =
      runtimeInstallTransitions[job.state] || [];

    if (!allowed.includes(nextState)) {
      const error = new Error(
        `Invalid runtime install transition: ` +
        `${job.state} -> ${nextState}`
      );

      error.statusCode = 409;
      throw error;
    }

    job.state = nextState;
  }

  if (
    progress &&
    typeof progress === "object"
  ) {
    if (
      Number.isFinite(progress.percent)
    ) {
      job.progress.percent = Math.max(
        0,
        Math.min(100, progress.percent)
      );
    }

    if (
      Number.isFinite(progress.downloadedBytes)
    ) {
      job.progress.downloadedBytes =
        Math.max(0, progress.downloadedBytes);
    }

    if (
      Number.isFinite(progress.totalBytes)
    ) {
      job.progress.totalBytes =
        Math.max(0, progress.totalBytes);
    }

    if (
      Number.isFinite(progress.speedBytesPerSecond)
    ) {
      job.progress.speedBytesPerSecond =
        Math.max(
          0,
          progress.speedBytesPerSecond
        );
    }
  }

  if (job.state === "completed") {
    job.progress.percent = 100;
    job.completedAt = new Date().toISOString();
  }

  if (
    ["failed", "cancelled", "rolled-back"].includes(
      job.state
    )
  ) {
    job.completedAt = new Date().toISOString();
  }

  job.updatedAt = new Date().toISOString();

  writeRuntimeInstallState(state);

  return job;
}

function getRuntimeInstallJob(jobId) {
  const state = readRuntimeInstallState();

  return state.jobs.find(
    (job) => job.id === jobId
  ) || null;
}

function listRuntimeInstallJobs() {
  return readRuntimeInstallState().jobs;
}

function readJsonRequestBody(req, limitBytes = 1048576) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      size += chunk.length;

      if (size > limitBytes) {
        const error = new Error(
          "Request body is too large."
        );

        error.statusCode = 413;
        reject(error);
        req.destroy();
        return;
      }

      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }

      let parsed;

      try {
        parsed = JSON.parse(
          Buffer.concat(chunks).toString("utf8")
        );
      } catch {
        const error = new Error(
          "Invalid JSON request body."
        );

        error.statusCode = 400;
        reject(error);
        return;
      }

      // Kept out of the try above: a failure here is not invalid JSON, and
      // reporting it as such would send anyone looking in the wrong direction.
      if (
        String(req.url || "").split("?")[0].startsWith("/api/storage/")
      ) {
        const violation = storagePathViolation(parsed);

        if (violation) {
          const error = new Error(
            `${violation.field} has to be inside the app folder or the external drive.`
          );

          error.statusCode = 403;
          reject(error);
          return;
        }
      }

      resolve(parsed);
    });

    req.on("error", reject);
  });
}


// LUKE_AI_RUNTIME_SAFE_DOWNLOAD_WORKER_V1
const runtimeDownloadControllers = new Map();

function getRuntimeDownloadRoot(job) {
  if (
    typeof job.downloadDirectory === "string" &&
    job.downloadDirectory.trim()
  ) {
    return expandRuntimeHomePath(
      job.downloadDirectory
    );
  }

  const storage =
    resolveRuntimeStorageDirectory({
      create: true,
      createFallback: true,
    });

  if (
    !storage.ok ||
    !storage.selectedDirectory
  ) {
    const error = new Error(
      "No writable runtime download directory is available."
    );

    error.code =
      "RUNTIME_STORAGE_UNAVAILABLE";

    throw error;
  }

  return storage.selectedDirectory;
}

function getRuntimeJobPaths(job) {
  const root = getRuntimeDownloadRoot(job);
  const jobRoot = path.join(
    root,
    ".luke-runtime",
    job.id
  );

  return {
    root,
    jobRoot,
    temporaryFile: path.join(
      jobRoot,
      "download.part"
    ),
    verifiedFile: path.join(
      jobRoot,
      "download.verified"
    ),
    installDirectory: path.join(
      root,
      "installed",
      job.dependencyId
    ),
    backupDirectory: path.join(
      root,
      ".luke-runtime-backups",
      `${job.dependencyId}-${job.id}`
    ),
  };
}

function ensureWritableDirectory(directory) {
  fs.mkdirSync(directory, {
    recursive: true,
  });

  fs.accessSync(
    directory,
    fs.constants.W_OK
  );
}

function calculateFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = require("node:crypto").createHash("sha256");
    const input = fs.createReadStream(filePath);

    input.on("error", reject);

    input.on("data", (chunk) => {
      hash.update(chunk);
    });

    input.on("end", () => {
      resolve(hash.digest("hex"));
    });
  });
}

function removeRuntimePath(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) {
    return;
  }

  fs.rmSync(targetPath, {
    recursive: true,
    force: true,
  });
}

function copyRuntimePath(source, destination) {
  if (!fs.existsSync(source)) {
    return;
  }

  ensureWritableDirectory(
    path.dirname(destination)
  );

  fs.cpSync(
    source,
    destination,
    {
      recursive: true,
      force: true,
    }
  );
}

function updateRuntimeJobFields(
  jobId,
  fields = {}
) {
  const state = readRuntimeInstallState();

  const job = state.jobs.find(
    (item) => item.id === jobId
  );

  if (!job) {
    const error = new Error(
      `Runtime install job not found: ${jobId}`
    );

    error.statusCode = 404;
    throw error;
  }

  Object.assign(job, fields);
  job.updatedAt = new Date().toISOString();

  writeRuntimeInstallState(state);

  return job;
}

function getRuntimeDependencyAsset(
  dependencyId,
  override = {}
) {
  const catalog = readRuntimeDependencyCatalog();

  const dependency = catalog.dependencies.find(
    (item) => item.id === dependencyId
  );

  if (!dependency) {
    const error = new Error(
      `Unknown runtime dependency: ${dependencyId}`
    );

    error.statusCode = 404;
    throw error;
  }

  const source = {
    ...(dependency.download || {}),
    ...(override || {}),
  };

  if (
    typeof source.url !== "string" ||
    !source.url.trim()
  ) {
    const error = new Error(
      `No download URL configured for ${dependencyId}`
    );

    error.statusCode = 400;
    throw error;
  }

  if (
    typeof source.sha256 !== "string" ||
    !/^[a-fA-F0-9]{64}$/.test(source.sha256)
  ) {
    const error = new Error(
      `A valid SHA256 is required for ${dependencyId}`
    );

    error.statusCode = 400;
    throw error;
  }

  return {
    dependency,
    url: source.url.trim(),
    sha256: source.sha256.toLowerCase(),
    filename:
      typeof source.filename === "string" &&
      source.filename.trim()
        ? path.basename(source.filename.trim())
        : `${dependencyId}.package`,
  };
}

async function downloadRuntimeAsset(
  job,
  asset,
  controller
) {
  const paths = getRuntimeJobPaths(job);

  ensureWritableDirectory(paths.jobRoot);

  removeRuntimePath(paths.temporaryFile);
  removeRuntimePath(paths.verifiedFile);

  const response = await fetch(
    asset.url,
    {
      redirect: "follow",
      signal: controller.signal,
    }
  );

  if (!response.ok || !response.body) {
    throw new Error(
      `Runtime download failed with HTTP ${response.status}`
    );
  }

  const totalBytesHeader =
    response.headers.get("content-length");

  const totalBytes =
    totalBytesHeader &&
    Number.isFinite(Number(totalBytesHeader))
      ? Number(totalBytesHeader)
      : null;

  const output = fs.createWriteStream(
    paths.temporaryFile,
    {
      flags: "wx",
    }
  );

  const reader = response.body.getReader();
  const startedAt = Date.now();
  let downloadedBytes = 0;
  let lastPersistedAt = 0;

  try {
    while (true) {
      const result = await reader.read();

      if (result.done) {
        break;
      }

      const chunk = Buffer.from(result.value);

      await new Promise((resolve, reject) => {
        output.write(chunk, (error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });

      downloadedBytes += chunk.length;

      const now = Date.now();

      if (
        now - lastPersistedAt >= 250 ||
        (
          totalBytes &&
          downloadedBytes >= totalBytes
        )
      ) {
        const elapsedSeconds = Math.max(
          0.001,
          (now - startedAt) / 1000
        );

        const percent = totalBytes
          ? Math.min(
              99,
              Math.floor(
                downloadedBytes /
                totalBytes *
                100
              )
            )
          : 0;

        updateRuntimeInstallJob(
          job.id,
          undefined,
          {
            percent,
            downloadedBytes,
            totalBytes,
            speedBytesPerSecond:
              Math.floor(
                downloadedBytes /
                elapsedSeconds
              ),
          }
        );

        lastPersistedAt = now;
      }
    }
  } finally {
    await new Promise((resolve) => {
      output.end(resolve);
    });
  }

  return {
    ...paths,
    downloadedBytes,
    totalBytes,
  };
}

async function verifyRuntimeDownload(
  job,
  asset,
  paths
) {
  const actualSha256 =
    await calculateFileSha256(
      paths.temporaryFile
    );

  updateRuntimeJobFields(
    job.id,
    {
      checksum: {
        algorithm: "sha256",
        expected: asset.sha256,
        actual: actualSha256,
        verified:
          actualSha256 === asset.sha256,
      },
    }
  );

  if (actualSha256 !== asset.sha256) {
    const error = new Error(
      "Runtime package SHA256 verification failed."
    );

    error.code = "CHECKSUM_MISMATCH";
    throw error;
  }

  fs.renameSync(
    paths.temporaryFile,
    paths.verifiedFile
  );

  return actualSha256;
}

function prepareRuntimeRollback(job, paths) {
  removeRuntimePath(paths.backupDirectory);

  if (fs.existsSync(paths.installDirectory)) {
    copyRuntimePath(
      paths.installDirectory,
      paths.backupDirectory
    );
  }

  updateRuntimeJobFields(
    job.id,
    {
      rollback: {
        backupDirectory:
          paths.backupDirectory,
        previousInstallExisted:
          fs.existsSync(
            paths.backupDirectory
          ),
        restored: false,
      },
    }
  );
}

function installRuntimePackage(job, asset, paths) {
  ensureWritableDirectory(
    paths.installDirectory
  );

  const destination = path.join(
    paths.installDirectory,
    asset.filename
  );

  fs.copyFileSync(
    paths.verifiedFile,
    destination
  );

  updateRuntimeJobFields(
    job.id,
    {
      installedAsset: {
        path: destination,
        filename: asset.filename,
        sha256: asset.sha256,
      },
    }
  );

  return destination;
}

function rollbackRuntimeInstallation(
  job,
  paths
) {
  removeRuntimePath(
    paths.installDirectory
  );

  if (
    fs.existsSync(
      paths.backupDirectory
    )
  ) {
    copyRuntimePath(
      paths.backupDirectory,
      paths.installDirectory
    );
  }

  updateRuntimeJobFields(
    job.id,
    {
      rollback: {
        ...job.rollback,
        restored: true,
        restoredAt:
          new Date().toISOString(),
      },
    }
  );
}

async function runRuntimeInstallJob(
  jobId,
  assetOverride = {}
) {
  let job = getRuntimeInstallJob(jobId);

  if (!job) {
    throw new Error(
      `Runtime install job not found: ${jobId}`
    );
  }

  const controller = new AbortController();

  runtimeDownloadControllers.set(
    jobId,
    controller
  );

  let paths = null;

  try {
    const asset = getRuntimeDependencyAsset(
      job.dependencyId,
      assetOverride
    );

    job = updateRuntimeInstallJob(
      jobId,
      "preparing",
      {
        percent: 1,
      }
    );

    paths = getRuntimeJobPaths(job);

    ensureWritableDirectory(paths.root);
    ensureWritableDirectory(paths.jobRoot);

    updateRuntimeJobFields(
      jobId,
      {
        source: {
          url: asset.url,
          filename: asset.filename,
        },
        error: null,
      }
    );

    job = updateRuntimeInstallJob(
      jobId,
      "downloading",
      {
        percent: 2,
      }
    );

    paths = await downloadRuntimeAsset(
      job,
      asset,
      controller
    );

    job = updateRuntimeInstallJob(
      jobId,
      "verifying",
      {
        percent: 99,
        downloadedBytes:
          paths.downloadedBytes,
        totalBytes:
          paths.totalBytes ||
          paths.downloadedBytes,
      }
    );

    await verifyRuntimeDownload(
      job,
      asset,
      paths
    );

    job = updateRuntimeInstallJob(
      jobId,
      "installing",
      {
        percent: 99,
      }
    );

    prepareRuntimeRollback(
      job,
      paths
    );

    installRuntimePackage(
      job,
      asset,
      paths
    );

    job = updateRuntimeInstallJob(
      jobId,
      "completed",
      {
        percent: 100,
      }
    );

    updateRuntimeJobFields(
      jobId,
      {
        error: null,
      }
    );

    removeRuntimePath(paths.jobRoot);

    return getRuntimeInstallJob(jobId);
  } catch (error) {
    job = getRuntimeInstallJob(jobId);

    const cancelled =
      error &&
      (
        error.name === "AbortError" ||
        error.code === "ABORT_ERR"
      );

    if (cancelled) {
      if (
        job &&
        ![
          "completed",
          "cancelled",
          "rolled-back",
        ].includes(job.state)
      ) {
        updateRuntimeInstallJob(
          jobId,
          "cancelled"
        );
      }
    } else {
      if (
        job &&
        job.state === "installing"
      ) {
        updateRuntimeInstallJob(
          jobId,
          "rolling-back"
        );

        rollbackRuntimeInstallation(
          getRuntimeInstallJob(jobId),
          paths || getRuntimeJobPaths(job)
        );

        updateRuntimeInstallJob(
          jobId,
          "rolled-back"
        );
      } else if (
        job &&
        ![
          "failed",
          "cancelled",
          "rolled-back",
        ].includes(job.state)
      ) {
        updateRuntimeInstallJob(
          jobId,
          "failed"
        );
      }

      updateRuntimeJobFields(
        jobId,
        {
          error: {
            message:
              error instanceof Error
                ? error.message
                : String(error),
            code:
              error && error.code
                ? String(error.code)
                : null,
            occurredAt:
              new Date().toISOString(),
          },
        }
      );
    }

    if (paths) {
      removeRuntimePath(
        paths.temporaryFile
      );

      removeRuntimePath(
        paths.verifiedFile
      );
    }

    throw error;
  } finally {
    runtimeDownloadControllers.delete(jobId);
  }
}

function startRuntimeInstallJob(
  jobId,
  assetOverride = {}
) {
  setImmediate(() => {
    runRuntimeInstallJob(
      jobId,
      assetOverride
    ).catch((error) => {
      console.error(
        `[runtime] Install job ${jobId} failed:`,
        error instanceof Error
          ? error.message
          : String(error)
      );
    });
  });
}

function cancelRuntimeInstallWorker(jobId) {
  const controller =
    runtimeDownloadControllers.get(jobId);

  if (controller) {
    controller.abort();
    return true;
  }

  return false;
}


// LUKE_AI_RUNTIME_STORAGE_AVAILABILITY_V1
function expandRuntimeHomePath(value) {
  if (
    typeof value !== "string" ||
    !value.trim()
  ) {
    return "";
  }

  const homeDirectory =
    process.env.HOME ||
    process.env.USERPROFILE ||
    ROOT;

  return path.resolve(
    value.trim().replace(
      /^~(?=$|\/)/,
      homeDirectory
    )
  );
}

function inspectRuntimeStorageDirectory(
  directory,
  options = {}
) {
  const resolvedPath =
    expandRuntimeHomePath(directory);

  const result = {
    path: resolvedPath,
    exists: false,
    directory: false,
    writable: false,
    created: false,
    freeBytes: null,
    totalBytes: null,
    error: null,
  };

  if (!resolvedPath) {
    result.error =
      "Runtime storage path is empty.";

    return result;
  }

  try {
    if (
      !fs.existsSync(resolvedPath) &&
      options.create === true
    ) {
      fs.mkdirSync(
        resolvedPath,
        {
          recursive: true,
        }
      );

      result.created = true;
    }

    result.exists =
      fs.existsSync(resolvedPath);

    if (!result.exists) {
      return result;
    }

    result.directory =
      fs.statSync(resolvedPath).isDirectory();

    if (!result.directory) {
      result.error =
        "Runtime storage path is not a directory.";

      return result;
    }

    fs.accessSync(
      resolvedPath,
      fs.constants.W_OK
    );

    result.writable = true;

    if (typeof fs.statfsSync === "function") {
      const stats =
        fs.statfsSync(resolvedPath);

      result.freeBytes =
        Number(stats.bavail) *
        Number(stats.bsize);

      result.totalBytes =
        Number(stats.blocks) *
        Number(stats.bsize);
    }
  } catch (error) {
    result.error =
      error instanceof Error
        ? error.message
        : String(error);
  }

  return result;
}

function resolveRuntimeStorageDirectory(
  options = {}
) {
  const catalog =
    readRuntimeDependencyCatalog();

  const policy =
    catalog.storagePolicy || {};

  const minimumFreeBytes =
    Number.isFinite(
      Number(policy.minimumFreeBytes)
    )
      ? Number(policy.minimumFreeBytes)
      : 0;

  // LUKE_AI_RUNTIME_STORAGE_MOUNT_GUARD_V1
  const preferredDirectory =
    expandRuntimeHomePath(
      catalog.defaultDownloadDirectory
    );

  const configuredExternalRoot =
    expandRuntimeHomePath(
      policy.externalVolumeRoot || ""
    );

  const externalRootMounted =
    Boolean(configuredExternalRoot) &&
    fs.existsSync(configuredExternalRoot) &&
    fs.statSync(configuredExternalRoot).isDirectory();

  const preferredIsInsideExternalRoot =
    externalRootMounted &&
    (
      preferredDirectory === configuredExternalRoot ||
      preferredDirectory.startsWith(
        `${configuredExternalRoot}${path.sep}`
      )
    );

  const mayCreateExternalDirectory =
    options.create === true &&
    policy.createDirectoryWhenWritable === true &&
    preferredIsInsideExternalRoot;

  const external =
    inspectRuntimeStorageDirectory(
      preferredDirectory,
      {
        create: mayCreateExternalDirectory,
      }
    );

  external.volumeRoot =
    configuredExternalRoot || null;

  external.volumeMounted =
    externalRootMounted;

  external.creationAllowed =
    mayCreateExternalDirectory;

  const externalHasSpace =
    external.freeBytes === null ||
    external.freeBytes >= minimumFreeBytes;

  const externalAvailable =
    external.exists &&
    external.directory &&
    external.writable &&
    externalHasSpace;

  const fallback =
    inspectRuntimeStorageDirectory(
      catalog.fallbackDownloadDirectory,
      {
        create:
          options.createFallback !== false,
      }
    );

  const fallbackHasSpace =
    fallback.freeBytes === null ||
    fallback.freeBytes >= minimumFreeBytes;

  const fallbackAvailable =
    fallback.exists &&
    fallback.directory &&
    fallback.writable &&
    fallbackHasSpace;

  let selected = null;
  let usingFallback = false;
  let reason = null;

  if (externalAvailable) {
    selected = external;
  } else if (
    policy.fallbackWhenUnavailable !== false &&
    fallbackAvailable
  ) {
    selected = fallback;
    usingFallback = true;

    if (!external.exists) {
      reason = "external-drive-not-mounted";
    } else if (!external.directory) {
      reason = "external-path-not-directory";
    } else if (!external.writable) {
      reason = "external-path-not-writable";
    } else if (!externalHasSpace) {
      reason = "external-drive-low-space";
    } else {
      reason = "external-drive-unavailable";
    }
  } else {
    reason = "no-writable-storage";
  }

  return {
    ok: Boolean(selected),
    preferredDirectory,
    externalVolumeRoot:
      configuredExternalRoot || null,
    externalVolumeMounted:
      externalRootMounted,
    externalDirectoryCreationAllowed:
      mayCreateExternalDirectory,
    fallbackDirectory:
      expandRuntimeHomePath(
        catalog.fallbackDownloadDirectory
      ),
    selectedDirectory:
      selected?.path || null,
    usingFallback,
    reason,
    minimumFreeBytes,
    external,
    fallback,
  };
}


// LUKE_AI_RUNTIME_STORAGE_CLEANUP_V1
const runtimeCleanupCategories = {
  outputs: {
    label: "Generated outputs",
    path: path.join(ROOT, "app", "outputs"),
    cleanupAllowed: true,
    preserveDirectory: true,
  },
  transcriptions: {
    label: "Transcriptions",
    path: path.join(ROOT, "app", "transcriptions"),
    cleanupAllowed: true,
    preserveDirectory: true,
  },
  cache: {
    label: "Runtime cache",
    resolvePath() {
      const storage =
        resolveRuntimeStorageDirectory({
          create: false,
          createFallback: true,
        });

      return storage.selectedDirectory
        ? path.join(
            storage.selectedDirectory,
            ".luke-runtime"
          )
        : null;
    },
    cleanupAllowed: true,
    preserveDirectory: true,
  },
  backups: {
    label: "Runtime backups",
    resolvePath() {
      const storage =
        resolveRuntimeStorageDirectory({
          create: false,
          createFallback: true,
        });

      return storage.selectedDirectory
        ? path.join(
            storage.selectedDirectory,
            ".luke-runtime-backups"
          )
        : null;
    },
    cleanupAllowed: true,
    preserveDirectory: true,
  },
  models: {
    label: "AI models",
    path: path.join(ROOT, "app", "models"),
    cleanupAllowed: false,
    preserveDirectory: true,
  },
  chatHistory: {
    label: "Chat history",
    path: path.join(ROOT, "app", "chat-history"),
    cleanupAllowed: false,
    preserveDirectory: true,
  },
  installedRuntimes: {
    label: "Installed runtimes",
    resolvePath() {
      const storage =
        resolveRuntimeStorageDirectory({
          create: false,
          createFallback: true,
        });

      return storage.selectedDirectory
        ? path.join(
            storage.selectedDirectory,
            "installed"
          )
        : null;
    },
    cleanupAllowed: false,
    preserveDirectory: true,
  },
};

function resolveRuntimeCleanupCategoryPath(
  category
) {
  if (!category) {
    return null;
  }

  if (typeof category.resolvePath === "function") {
    return category.resolvePath();
  }

  return category.path || null;
}

function collectRuntimeProtectedPaths() {
  const protectedPaths = new Set();
  const state = readRuntimeInstallState();

  for (const job of state.jobs) {
    if (
      !job ||
      ![
        "queued",
        "preparing",
        "downloading",
        "verifying",
        "installing",
        "rolling-back",
      ].includes(job.state)
    ) {
      continue;
    }

    const paths = getRuntimeJobPaths(job);

    for (const protectedPath of [
      paths.jobRoot,
      paths.temporaryFile,
      paths.verifiedFile,
      paths.installDirectory,
      paths.backupDirectory,
      job.installedAsset?.path,
    ]) {
      if (protectedPath) {
        protectedPaths.add(
          path.resolve(protectedPath)
        );
      }
    }
  }

  return [...protectedPaths];
}

function isRuntimePathProtected(
  candidatePath,
  protectedPaths
) {
  const candidate = path.resolve(candidatePath);

  return protectedPaths.some(
    (protectedPath) =>
      isPathInside(candidate, protectedPath) ||
      isPathInside(protectedPath, candidate)
  );
}

// LUKE_AI_RUNTIME_STORAGE_CLEANUP_PROTECTION_FIX_V1
function isRuntimeCleanupRootBlocked(
  cleanupRoot,
  protectedPaths
) {
  const resolvedRoot = path.resolve(cleanupRoot);

  return protectedPaths.some(
    (protectedPath) =>
      isPathInside(
        path.resolve(protectedPath),
        resolvedRoot
      )
  );
}

function inspectRuntimeStorageEntry(
  entryPath,
  protectedPaths
) {
  const resolvedPath = path.resolve(entryPath);

  const result = {
    path: resolvedPath,
    exists: false,
    type: "missing",
    sizeBytes: 0,
    fileCount: 0,
    directoryCount: 0,
    symlinkCount: 0,
    protected: isRuntimeCleanupRootBlocked(
      resolvedPath,
      protectedPaths
    ),
    error: null,
  };

  if (!fs.existsSync(resolvedPath)) {
    return result;
  }

  try {
    const rootStat = fs.lstatSync(resolvedPath);

    result.exists = true;

    if (rootStat.isSymbolicLink()) {
      result.type = "symlink";
      result.symlinkCount = 1;
      result.protected = true;
      return result;
    }

    if (rootStat.isFile()) {
      result.type = "file";
      result.sizeBytes = rootStat.size;
      result.fileCount = 1;
      return result;
    }

    if (!rootStat.isDirectory()) {
      result.type = "other";
      result.protected = true;
      return result;
    }

    result.type = "directory";

    const stack = [resolvedPath];

    while (stack.length > 0) {
      const current = stack.pop();

      let entries = [];

      try {
        entries = fs.readdirSync(
          current,
          {
            withFileTypes: true,
          }
        );
      } catch (error) {
        result.error =
          error instanceof Error
            ? error.message
            : String(error);

        continue;
      }

      for (const entry of entries) {
        const childPath = path.join(
          current,
          entry.name
        );

        let stat;

        try {
          stat = fs.lstatSync(childPath);
        } catch {
          continue;
        }

        if (stat.isSymbolicLink()) {
          result.symlinkCount += 1;
          continue;
        }

        if (stat.isDirectory()) {
          result.directoryCount += 1;
          stack.push(childPath);
          continue;
        }

        if (stat.isFile()) {
          result.fileCount += 1;
          result.sizeBytes += stat.size;
        }
      }
    }
  } catch (error) {
    result.error =
      error instanceof Error
        ? error.message
        : String(error);
  }

  return result;
}

function buildRuntimeStorageUsage() {
  const protectedPaths =
    collectRuntimeProtectedPaths();

  const categories = Object.entries(
    runtimeCleanupCategories
  ).map(([id, category]) => {
    const categoryPath =
      resolveRuntimeCleanupCategoryPath(
        category
      );

    const usage = categoryPath
      ? inspectRuntimeStorageEntry(
          categoryPath,
          protectedPaths
        )
      : {
          path: null,
          exists: false,
          type: "missing",
          sizeBytes: 0,
          fileCount: 0,
          directoryCount: 0,
          symlinkCount: 0,
          protected: false,
          error: null,
        };

    return {
      id,
      label: category.label,
      cleanupAllowed:
        category.cleanupAllowed === true,
      preserveDirectory:
        category.preserveDirectory === true,
      ...usage,
    };
  });

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    protectedPaths,
    summary: {
      totalBytes: categories.reduce(
        (total, category) =>
          total + category.sizeBytes,
        0
      ),
      cleanableBytes: categories
        .filter(
          (category) =>
            category.cleanupAllowed &&
            !category.protected
        )
        .reduce(
          (total, category) =>
            total + category.sizeBytes,
          0
        ),
      categoryCount: categories.length,
      protectedCategoryCount:
        categories.filter(
          (category) => category.protected
        ).length,
    },
    categories,
  };
}

function removeRuntimeCleanupContents(
  rootPath,
  protectedPaths,
  options = {}
) {
  const resolvedRoot = path.resolve(rootPath);

  const result = {
    deletedBytes: 0,
    deletedFiles: 0,
    deletedDirectories: 0,
    skippedProtected: [],
    skippedSymlinks: [],
    errors: [],
  };

  if (!fs.existsSync(resolvedRoot)) {
    return result;
  }

  const rootStat = fs.lstatSync(resolvedRoot);

  if (
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory()
  ) {
    result.errors.push(
      "Cleanup root must be a real directory."
    );

    return result;
  }

  function visit(directory) {
    let entries = [];

    try {
      entries = fs.readdirSync(
        directory,
        {
          withFileTypes: true,
        }
      );
    } catch (error) {
      result.errors.push(
        error instanceof Error
          ? error.message
          : String(error)
      );

      return;
    }

    for (const entry of entries) {
      const childPath = path.join(
        directory,
        entry.name
      );

      if (
        !isPathInside(
          resolvedRoot,
          childPath
        )
      ) {
        result.errors.push(
          `Unsafe cleanup path rejected: ${childPath}`
        );

        continue;
      }

      let stat;

      try {
        stat = fs.lstatSync(childPath);
      } catch {
        continue;
      }

      if (stat.isSymbolicLink()) {
        result.skippedSymlinks.push(
          childPath
        );

        continue;
      }

      if (
        isRuntimePathProtected(
          childPath,
          protectedPaths
        )
      ) {
        result.skippedProtected.push(
          childPath
        );

        continue;
      }

      if (stat.isDirectory()) {
        visit(childPath);

        if (options.dryRun !== true) {
          try {
            const remaining =
              fs.readdirSync(childPath);

            if (remaining.length === 0) {
              fs.rmdirSync(childPath);
              result.deletedDirectories += 1;
            }
          } catch (error) {
            result.errors.push(
              error instanceof Error
                ? error.message
                : String(error)
            );
          }
        }

        continue;
      }

      if (stat.isFile()) {
        result.deletedBytes += stat.size;
        result.deletedFiles += 1;

        if (options.dryRun !== true) {
          try {
            fs.unlinkSync(childPath);
          } catch (error) {
            result.errors.push(
              error instanceof Error
                ? error.message
                : String(error)
            );
          }
        }
      }
    }
  }

  visit(resolvedRoot);

  return result;
}

function cleanupRuntimeStorageCategory(
  categoryId,
  options = {}
) {
  const category =
    runtimeCleanupCategories[categoryId];

  if (!category) {
    const error = new Error(
      `Unknown cleanup category: ${categoryId}`
    );

    error.statusCode = 404;
    throw error;
  }

  if (category.cleanupAllowed !== true) {
    const error = new Error(
      `Cleanup is not allowed for ${categoryId}`
    );

    error.statusCode = 403;
    throw error;
  }

  const categoryPath =
    resolveRuntimeCleanupCategoryPath(
      category
    );

  if (!categoryPath) {
    const error = new Error(
      `Cleanup path is unavailable for ${categoryId}`
    );

    error.statusCode = 503;
    throw error;
  }

  const protectedPaths =
    collectRuntimeProtectedPaths();

  if (
    isRuntimeCleanupRootBlocked(
      categoryPath,
      protectedPaths
    )
  ) {
    const error = new Error(
      `Cleanup category root is currently protected: ${categoryId}`
    );

    error.statusCode = 409;
    throw error;
  }

  const before =
    inspectRuntimeStorageEntry(
      categoryPath,
      protectedPaths
    );

  const cleanup =
    removeRuntimeCleanupContents(
      categoryPath,
      protectedPaths,
      {
        dryRun: options.dryRun === true,
      }
    );

  const after =
    options.dryRun === true
      ? before
      : inspectRuntimeStorageEntry(
          categoryPath,
          protectedPaths
        );

  return {
    ok: cleanup.errors.length === 0,
    categoryId,
    dryRun: options.dryRun === true,
    before,
    after,
    cleanup,
  };
}


// LUKE_AI_TEXT_MODEL_CATALOG_QUEUE_V1
const textModelCatalogPath = path.join(
  ROOT,
  "app",
  "config",
  "text-models",
  "signed-catalog.json"
);

const textModelPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-models",
  "catalog-policy.json"
);

const textModelQueuePath = path.join(
  ROOT,
  "app",
  "runtime-state",
  "text-models",
  "download-queue.json"
);

function readJsonFileStrict(filePath, label) {
  const value = JSON.parse(
    fs.readFileSync(filePath, "utf8")
  );

  if (!value || typeof value !== "object") {
    throw new Error(`${label} is invalid.`);
  }

  return value;
}

function writeJsonFileAtomic(filePath, value) {
  fs.mkdirSync(
    path.dirname(filePath),
    {
      recursive: true,
    }
  );

  const serialized =
    JSON.stringify(value, null, 2) + "\n";

  // Writing identical content is a no-op. A settings save that changed
  // nothing must not rewrite the file: the app runs from a git checkout,
  // and a rewrite of a tracked config is what turns an ordinary save into
  // a dirty file that the next update then refuses to merge over.
  try {
    if (
      fs.existsSync(filePath) &&
      fs.readFileSync(filePath, "utf8") ===
        serialized
    ) {
      return value;
    }
  } catch (_) {}

  const temporaryPath = `${filePath}.tmp`;

  fs.writeFileSync(
    temporaryPath,
    serialized,
    "utf8"
  );

  fs.renameSync(
    temporaryPath,
    filePath
  );

  return value;
}

function readTextModelCatalog() {
  const catalog = readJsonFileStrict(
    textModelCatalogPath,
    "Text model catalog"
  );

  if (!Array.isArray(catalog.models)) {
    throw new Error(
      "Text model catalog contains no models."
    );
  }

  return catalog;
}

function readTextModelPolicy() {
  return readJsonFileStrict(
    textModelPolicyPath,
    "Text model policy"
  );
}

function readTextModelQueue() {
  // The queue is per-machine state and ships with nothing, so the first read
  // creates it - the same as the installed-model registry, the model health
  // store and the feedback store already do. Without this the download queue
  // endpoint answered 500 on any checkout the app had not written to yet.
  if (!fs.existsSync(textModelQueuePath)) {
    const initial = {
      schemaVersion: 1,
      updatedAt: null,
      activeItemId: null,
      items: [],
    };

    writeJsonFileAtomic(
      textModelQueuePath,
      initial
    );

    return initial;
  }

  const queue = readJsonFileStrict(
    textModelQueuePath,
    "Text model queue"
  );

  if (!Array.isArray(queue.items)) {
    throw new Error(
      "Text model queue is invalid."
    );
  }

  return queue;
}

function writeTextModelQueue(queue) {
  queue.updatedAt = new Date().toISOString();

  writeJsonFileAtomic(
    textModelQueuePath,
    queue
  );
}

function getCatalogModelVariant(
  modelId,
  variantId
) {
  const catalog =
    readTextModelCatalog();

  const model =
    catalog.models.find(
      (item) =>
        item.id === modelId
    );

  if (!model) {
    const error = new Error(
      `Unknown text model: ${modelId}`
    );

    error.statusCode = 404;
    throw error;
  }

  const hardwareRecommendation =
    typeof getTextModelHardwareRecommendation ===
      "function"
      ? getTextModelHardwareRecommendation(
          modelId
        )
      : null;

  const selectedVariantId =
    variantId ||
    hardwareRecommendation
      ?.recommendedVariantId ||
    model.recommendedVariant ||
    model.variants?.[0]?.id;

  const variant =
    (model.variants || []).find(
      (item) =>
        item.id === selectedVariantId
    );

  if (!variant) {
    const error = new Error(
      `Unknown model variant: ${selectedVariantId}`
    );

    error.statusCode = 404;
    throw error;
  }

  return {
    model,
    variant,
  };
}

function validateTrustedModelDownload(
  model,
  variant
) {
  const catalog = readTextModelCatalog();

  const allowedHosts = new Set(
    catalog.trust?.allowedHosts || []
  );

  const allowedPublishers = new Set(
    catalog.trust?.allowedPublishers || []
  );

  if (!allowedPublishers.has(model.publisher)) {
    const error = new Error(
      "Model publisher is not trusted."
    );

    error.statusCode = 403;
    throw error;
  }

  const downloadUrl = new URL(
    variant.download?.url
  );

  const trustedTestLoopback =
    process.env.NODE_ENV === "test" &&
    downloadUrl.protocol === "http:" &&
    [
      "127.0.0.1",
      "localhost",
      "::1",
    ].includes(downloadUrl.hostname);

  if (
    (
      downloadUrl.protocol !== "https:" &&
      !trustedTestLoopback
    ) ||
    !allowedHosts.has(downloadUrl.hostname)
  ) {
    const error = new Error(
      "Model download URL is not trusted."
    );

    error.statusCode = 403;
    throw error;
  }
}

async function resolveHuggingFaceSha256(
  model,
  variant
) {
  if (
    typeof variant.download?.sha256 === "string" &&
    /^[a-f0-9]{64}$/i.test(
      variant.download.sha256
    )
  ) {
    return variant.download.sha256.toLowerCase();
  }

  if (
    variant.download?.provider !== "huggingface" ||
    variant.download?.resolveSha256FromMetadata !== true
  ) {
    throw new Error(
      "Trusted SHA256 is unavailable."
    );
  }

  const metadataUrl = new URL(
    variant.download.metadataUrl
  );

  if (
    metadataUrl.protocol !== "https:" ||
    metadataUrl.hostname !== "huggingface.co"
  ) {
    throw new Error(
      "Untrusted model metadata URL."
    );
  }

  const response = await fetch(
    metadataUrl,
    {
      headers: {
        accept: "application/json",
        "user-agent":
          "LUKE-AI-STUDIO/TextModelManager",
      },
    }
  );

  if (!response.ok) {
    throw new Error(
      `Unable to resolve model metadata: HTTP ${response.status}`
    );
  }

  const metadata = await response.json();

  const sibling = (
    metadata.siblings || []
  ).find(
    (item) =>
      item.rfilename === variant.filename
  );

  const sha256 =
    sibling?.lfs?.sha256 ||
    sibling?.xetHash ||
    null;

  if (
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(sha256)
  ) {
    throw new Error(
      "Model metadata did not provide a valid SHA256."
    );
  }

  return sha256.toLowerCase();
}

function sanitizeTextModelQueue(queue) {
  const policy = readTextModelPolicy();

  const maximumBatchSelection =
    Number(
      policy.downloadPolicy
        ?.maximumBatchSelection
    ) || 3;

  const activeItems = queue.items.filter(
    (item) =>
      ![
        "completed",
        "cancelled",
        "failed",
        "skipped",
      ].includes(item.state)
  );

  if (
    activeItems.length >
    maximumBatchSelection
  ) {
    throw new Error(
      `Text model queue cannot contain more than ${maximumBatchSelection} active items.`
    );
  }

  return queue;
}

async function enqueueTextModel(
  modelId,
  variantId
) {
  const policy = readTextModelPolicy();

  const maximumBatchSelection =
    Number(
      policy.downloadPolicy
        ?.maximumBatchSelection
    ) || 3;

  const queue = readTextModelQueue();

  const activeItems = queue.items.filter(
    (item) =>
      ![
        "completed",
        "cancelled",
        "failed",
        "skipped",
      ].includes(item.state)
  );

  if (
    activeItems.length >=
    maximumBatchSelection
  ) {
    const error = new Error(
      `เลือกดาวน์โหลดได้สูงสุด ${maximumBatchSelection} โมเดลต่อชุด`
    );

    error.statusCode = 409;
    throw error;
  }

  const duplicate = activeItems.find(
    (item) =>
      item.modelId === modelId &&
      item.variantId === variantId
  );

  if (duplicate) {
    const error = new Error(
      "โมเดลนี้อยู่ในคิวดาวน์โหลดแล้ว"
    );

    error.statusCode = 409;
    throw error;
  }

  const {
    model,
    variant,
  } = getCatalogModelVariant(
    modelId,
    variantId
  );

  const hardwareStatus =
    getTextModelHardwareRecommendation(
      modelId
    );

  const selectedHardwareVariant =
    hardwareStatus
      ?.variants
      ?.find(
        (item) =>
          item.id === variant.id
      );

  if (
    selectedHardwareVariant &&
    selectedHardwareVariant.downloadable !==
      true
  ) {
    const insufficientStorage =
      selectedHardwareVariant
        .reasons
        ?.includes(
          "insufficient-storage"
        );

    const error = new Error(
      insufficientStorage
        ? "พื้นที่จัดเก็บไม่เพียงพอสำหรับโมเดลนี้"
        : "โมเดลรุ่นนี้ไม่เหมาะกับสเปกเครื่องปัจจุบัน"
    );

    error.statusCode = 409;
    error.code =
      insufficientStorage
        ? "INSUFFICIENT_STORAGE"
        : "HARDWARE_INCOMPATIBLE";

    throw error;
  }

  validateTrustedModelDownload(
    model,
    variant
  );

  const sha256 =
    await resolveHuggingFaceSha256(
      model,
      variant
    );

  const now = new Date().toISOString();

  const item = {
    id:
      `text-model-${Date.now()}-` +
      Math.random().toString(16).slice(2, 10),
    modelId: model.id,
    variantId: variant.id,
    publisher: model.publisher,
    modelName:
      model.name?.th ||
      model.name?.en ||
      model.id,
    version: model.version,
    format: model.format,
    runtime: model.runtime,
    filename: variant.filename,
    sizeBytes: variant.sizeBytes,
    quantization: variant.quantization,
    download: {
      url: variant.download.url,
      sha256,
    },
    state: "queued",
    progress: {
      percent: 0,
      downloadedBytes: 0,
      totalBytes: variant.sizeBytes,
      speedBytesPerSecond: 0,
    },
    queuePosition:
      activeItems.length + 1,
    createdAt: now,
    updatedAt: now,
  };

  queue.items.push(item);

  sanitizeTextModelQueue(queue);
  writeTextModelQueue(queue);

  startTextModelQueueWorker();

  return item;
}


// LUKE_AI_TEXT_MODEL_DOWNLOAD_WORKER_V1
const textModelDownloadControllers = new Map();
let textModelQueueWorkerRunning = false;

const textModelTerminalStates = new Set([
  "completed",
  "cancelled",
  "failed",
  "skipped",
]);

function getTextModelQueueItem(itemId) {
  return (
    readTextModelQueue().items.find(
      (item) => item.id === itemId
    ) || null
  );
}

function updateTextModelQueueItem(
  itemId,
  updates = {}
) {
  const queue = readTextModelQueue();

  const item = queue.items.find(
    (entry) => entry.id === itemId
  );

  if (!item) {
    const error = new Error(
      `Text model queue item not found: ${itemId}`
    );

    error.statusCode = 404;
    throw error;
  }

  if (
    updates.progress &&
    typeof updates.progress === "object"
  ) {
    item.progress = {
      ...(item.progress || {}),
      ...updates.progress,
    };
  }

  for (
    const [key, value]
    of Object.entries(updates)
  ) {
    if (key !== "progress") {
      item[key] = value;
    }
  }

  item.updatedAt = new Date().toISOString();

  writeTextModelQueue(queue);

  return item;
}

function normalizeTextModelQueuePositions() {
  const queue = readTextModelQueue();

  const activeItems = queue.items
    .filter(
      (item) =>
        !textModelTerminalStates.has(item.state)
    )
    .sort(
      (left, right) =>
        Number(left.queuePosition || 0) -
        Number(right.queuePosition || 0)
    );

  activeItems.forEach((item, index) => {
    item.queuePosition = index + 1;
  });

  writeTextModelQueue(queue);
}

function getNextQueuedTextModelItem() {
  return (
    readTextModelQueue()
      .items
      .filter(
        (item) => item.state === "queued"
      )
      .sort(
        (left, right) =>
          Number(left.queuePosition || 0) -
          Number(right.queuePosition || 0)
      )[0] || null
  );
}

function getTextModelStorageRoot() {
  if (
    typeof resolveRuntimeStorageDirectory ===
    "function"
  ) {
    const storage =
      resolveRuntimeStorageDirectory({
        create: true,
        createFallback: true,
      });

    if (
      storage.ok &&
      storage.selectedDirectory
    ) {
      return storage.selectedDirectory;
    }
  }

  const homeDirectory =
    process.env.HOME ||
    process.env.USERPROFILE ||
    ROOT;

  const fallbackDirectory = path.join(
    homeDirectory,
    "Downloads",
    "LUKE-AI-STUDIO"
  );

  fs.mkdirSync(
    fallbackDirectory,
    {
      recursive: true,
    }
  );

  return fallbackDirectory;
}

function getTextModelItemPaths(item) {
  const storageRoot =
    getTextModelStorageRoot();

  const stagingDirectory = path.join(
    storageRoot,
    ".luke-text-model-staging",
    item.id
  );

  const modelDirectory = path.join(
    storageRoot,
    "models",
    "text",
    item.modelId,
    item.version,
    item.variantId
  );

  return {
    storageRoot,
    stagingDirectory,
    modelDirectory,
    temporaryFile: path.join(
      stagingDirectory,
      `${item.filename}.part`
    ),
    completedFile: path.join(
      modelDirectory,
      item.filename
    ),
  };
}

function calculateTextModelSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash =
      require("node:crypto")
        .createHash("sha256");

    const input =
      fs.createReadStream(filePath);

    input.on("error", reject);

    input.on("data", (chunk) => {
      hash.update(chunk);
    });

    input.on("end", () => {
      resolve(hash.digest("hex"));
    });
  });
}

async function downloadTextModelQueueItem(item) {
  const controller =
    new AbortController();

  textModelDownloadControllers.set(
    item.id,
    controller
  );

  const paths =
    getTextModelItemPaths(item);

  fs.mkdirSync(
    paths.stagingDirectory,
    {
      recursive: true,
    }
  );

  fs.mkdirSync(
    paths.modelDirectory,
    {
      recursive: true,
    }
  );

  let existingBytes = 0;

  if (fs.existsSync(paths.temporaryFile)) {
    existingBytes =
      fs.statSync(paths.temporaryFile).size;
  }

  const headers = {};

  if (existingBytes > 0) {
    headers.range =
      `bytes=${existingBytes}-`;
  }

  updateTextModelQueueItem(
    item.id,
    {
      state: "downloading",
      error: null,
      storage: {
        root: paths.storageRoot,
        temporaryFile:
          paths.temporaryFile,
        completedFile:
          paths.completedFile,
      },
      progress: {
        downloadedBytes:
          existingBytes,
      },
    }
  );

  const response = await fetch(
    item.download.url,
    {
      headers,
      redirect: "follow",
      signal: controller.signal,
    }
  );

  if (
    !response.ok ||
    !response.body
  ) {
    throw new Error(
      `Model download failed with HTTP ${response.status}`
    );
  }

  const rangeAccepted =
    existingBytes > 0 &&
    response.status === 206;

  if (
    existingBytes > 0 &&
    !rangeAccepted
  ) {
    fs.rmSync(
      paths.temporaryFile,
      {
        force: true,
      }
    );

    existingBytes = 0;
  }

  const contentLength = Number(
    response.headers.get(
      "content-length"
    )
  );

  const totalBytes =
    Number.isFinite(contentLength)
      ? existingBytes + contentLength
      : Number(item.sizeBytes) || null;

  const output =
    fs.createWriteStream(
      paths.temporaryFile,
      {
        flags:
          rangeAccepted
            ? "a"
            : "w",
      }
    );

  const reader =
    response.body.getReader();

  let downloadedBytes =
    existingBytes;

  const startedAt = Date.now();
  let lastPersistedAt = 0;

  try {
    while (true) {
      const result =
        await reader.read();

      if (result.done) {
        break;
      }

      const chunk =
        Buffer.from(result.value);

      await new Promise(
        (resolve, reject) => {
          output.write(
            chunk,
            (error) => {
              if (error) {
                reject(error);
                return;
              }

              resolve();
            }
          );
        }
      );

      downloadedBytes +=
        chunk.length;

      const now = Date.now();

      if (
        now - lastPersistedAt >= 300
      ) {
        const elapsedSeconds =
          Math.max(
            0.001,
            (now - startedAt) / 1000
          );

        const sessionBytes =
          downloadedBytes -
          existingBytes;

        const percent =
          totalBytes
            ? Math.min(
                99,
                Math.floor(
                  downloadedBytes /
                  totalBytes *
                  100
                )
              )
            : 0;

        updateTextModelQueueItem(
          item.id,
          {
            progress: {
              percent,
              downloadedBytes,
              totalBytes,
              speedBytesPerSecond:
                Math.floor(
                  sessionBytes /
                  elapsedSeconds
                ),
            },
          }
        );

        lastPersistedAt = now;
      }
    }
  } finally {
    await new Promise((resolve) => {
      output.end(resolve);
    });
  }

  updateTextModelQueueItem(
    item.id,
    {
      state: "verifying",
      progress: {
        percent: 99,
        downloadedBytes,
        totalBytes:
          totalBytes ||
          downloadedBytes,
        speedBytesPerSecond: 0,
      },
    }
  );

  const actualSha256 =
    await calculateTextModelSha256(
      paths.temporaryFile
    );

  const expectedSha256 =
    String(
      item.download.sha256 || ""
    ).toLowerCase();

  if (
    !expectedSha256 ||
    actualSha256 !== expectedSha256
  ) {
    const error = new Error(
      "Text model SHA256 verification failed."
    );

    error.code = "CHECKSUM_MISMATCH";
    throw error;
  }

  if (fs.existsSync(paths.completedFile)) {
    const installedSha256 =
      await calculateTextModelSha256(
        paths.completedFile
      );

    if (installedSha256 === expectedSha256) {
      fs.rmSync(
        paths.temporaryFile,
        {
          force: true,
        }
      );
    } else {
      const conflictPath =
        `${paths.completedFile}.previous-${Date.now()}`;

      fs.renameSync(
        paths.completedFile,
        conflictPath
      );

      fs.renameSync(
        paths.temporaryFile,
        paths.completedFile
      );
    }
  } else {
    fs.renameSync(
      paths.temporaryFile,
      paths.completedFile
    );
  }

  fs.rmSync(
    paths.stagingDirectory,
    {
      recursive: true,
      force: true,
    }
  );

  const completedItem =
    updateTextModelQueueItem(
      item.id,
      {
        state: "completed",
        installedPath:
          paths.completedFile,
        checksum: {
          algorithm: "sha256",
          expected:
            expectedSha256,
          actual:
            actualSha256,
          verified: true,
        },
        completedAt:
          new Date().toISOString(),
        progress: {
          percent: 100,
          downloadedBytes,
          totalBytes:
            totalBytes ||
            downloadedBytes,
          speedBytesPerSecond: 0,
        },
      }
    );

  registerInstalledTextModel(
    completedItem
  );
}

async function processTextModelQueue() {
  if (textModelQueueWorkerRunning) {
    return;
  }

  textModelQueueWorkerRunning = true;

  try {
    while (true) {
      const item =
        getNextQueuedTextModelItem();

      if (!item) {
        break;
      }

      const queue =
        readTextModelQueue();

      queue.activeItemId = item.id;
      writeTextModelQueue(queue);

      try {
        await downloadTextModelQueueItem(
          item
        );
      } catch (error) {
        const latestItem =
          getTextModelQueueItem(item.id);

        const paused =
          latestItem?.state === "paused";

        const cancelled =
          latestItem?.state === "cancelled";

        updateTextModelQueueItem(
          item.id,
          {
            state:
              paused
                ? "paused"
                : cancelled
                  ? "cancelled"
                  : "failed",
            error:
              paused || cancelled
                ? null
                : {
                    message:
                      error instanceof Error
                        ? error.message
                        : String(error),
                    code:
                      error?.code
                        ? String(error.code)
                        : null,
                    occurredAt:
                      new Date().toISOString(),
                  },
          }
        );
      } finally {
        textModelDownloadControllers.delete(
          item.id
        );

        const latestQueue =
          readTextModelQueue();

        if (
          latestQueue.activeItemId ===
          item.id
        ) {
          latestQueue.activeItemId = null;
          writeTextModelQueue(
            latestQueue
          );
        }

        normalizeTextModelQueuePositions();
      }
    }
  } finally {
    textModelQueueWorkerRunning = false;
  }
}

function startTextModelQueueWorker() {
  setImmediate(() => {
    processTextModelQueue().catch(
      (error) => {
        console.error(
          "[text-models] Queue worker failed:",
          error instanceof Error
            ? error.message
            : String(error)
        );
      }
    );
  });
}

function pauseTextModelQueueItem(itemId) {
  const item =
    getTextModelQueueItem(itemId);

  if (!item) {
    const error = new Error(
      "Text model queue item not found."
    );

    error.statusCode = 404;
    throw error;
  }

  if (item.state !== "downloading") {
    const error = new Error(
      "Only an active download can be paused."
    );

    error.statusCode = 409;
    throw error;
  }

  updateTextModelQueueItem(
    itemId,
    {
      state: "paused",
    }
  );

  textModelDownloadControllers
    .get(itemId)
    ?.abort();

  return getTextModelQueueItem(itemId);
}

function resumeTextModelQueueItem(itemId) {
  const item =
    getTextModelQueueItem(itemId);

  if (!item) {
    const error = new Error(
      "Text model queue item not found."
    );

    error.statusCode = 404;
    throw error;
  }

  if (
    ![
      "paused",
      "failed",
    ].includes(item.state)
  ) {
    const error = new Error(
      "Only paused or failed downloads can resume."
    );

    error.statusCode = 409;
    throw error;
  }

  const updated =
    updateTextModelQueueItem(
      itemId,
      {
        state: "queued",
        error: null,
      }
    );

  startTextModelQueueWorker();

  return updated;
}

function cancelTextModelQueueItem(itemId) {
  const item =
    getTextModelQueueItem(itemId);

  if (!item) {
    const error = new Error(
      "Text model queue item not found."
    );

    error.statusCode = 404;
    throw error;
  }

  if (
    textModelTerminalStates.has(
      item.state
    )
  ) {
    const error = new Error(
      "Queue item is already finished."
    );

    error.statusCode = 409;
    throw error;
  }

  const updated =
    updateTextModelQueueItem(
      itemId,
      {
        state: "cancelled",
        cancelledAt:
          new Date().toISOString(),
      }
    );

  textModelDownloadControllers
    .get(itemId)
    ?.abort();

  normalizeTextModelQueuePositions();

  return updated;
}

function skipTextModelQueueItem(itemId) {
  const item =
    getTextModelQueueItem(itemId);

  if (!item) {
    const error = new Error(
      "Text model queue item not found."
    );

    error.statusCode = 404;
    throw error;
  }

  if (item.state !== "queued") {
    const error = new Error(
      "Only queued items can be skipped."
    );

    error.statusCode = 409;
    throw error;
  }

  const updated =
    updateTextModelQueueItem(
      itemId,
      {
        state: "skipped",
        skippedAt:
          new Date().toISOString(),
      }
    );

  normalizeTextModelQueuePositions();

  return updated;
}

function moveTextModelQueueItem(
  itemId,
  direction
) {
  const queue =
    readTextModelQueue();

  const activeItems = queue.items
    .filter(
      (item) =>
        !textModelTerminalStates.has(
          item.state
        )
    )
    .sort(
      (left, right) =>
        Number(left.queuePosition || 0) -
        Number(right.queuePosition || 0)
    );

  const index =
    activeItems.findIndex(
      (item) => item.id === itemId
    );

  if (index < 0) {
    const error = new Error(
      "Queue item is not movable."
    );

    error.statusCode = 404;
    throw error;
  }

  const targetIndex =
    direction === "up"
      ? index - 1
      : direction === "down"
        ? index + 1
        : 0;

  if (
    targetIndex < 0 ||
    targetIndex >= activeItems.length
  ) {
    return activeItems[index];
  }

  const current =
    activeItems[index];

  const target =
    activeItems[targetIndex];

  const currentPosition =
    current.queuePosition;

  current.queuePosition =
    target.queuePosition;

  target.queuePosition =
    currentPosition;

  writeTextModelQueue(queue);
  normalizeTextModelQueuePositions();

  return getTextModelQueueItem(itemId);
}


// LUKE_AI_TEXT_MODEL_UPDATE_MANAGER_V1
const installedTextModelsPath = path.join(
  ROOT,
  "app",
  "runtime-state",
  "text-models",
  "installed-models.json"
);

function readInstalledTextModels() {
  if (!fs.existsSync(installedTextModelsPath)) {
    const initialState = {
      schemaVersion: 1,
      updatedAt: null,
      activeModelId: null,
      models: [],
    };

    writeJsonFileAtomic(
      installedTextModelsPath,
      initialState
    );

    return initialState;
  }

  const registry = readJsonFileStrict(
    installedTextModelsPath,
    "Installed text model registry"
  );

  if (!Array.isArray(registry.models)) {
    throw new Error(
      "Installed text model registry is invalid."
    );
  }

  return registry;
}

function writeInstalledTextModels(registry) {
  registry.updatedAt =
    new Date().toISOString();

  writeJsonFileAtomic(
    installedTextModelsPath,
    registry
  );
}

function compareSemanticVersions(
  leftVersion,
  rightVersion
) {
  const normalize = (value) =>
    String(value || "0")
      .replace(/^v/i, "")
      .split(/[.+-]/)
      .slice(0, 3)
      .map((part) => {
        const numeric = Number.parseInt(
          part,
          10
        );

        return Number.isFinite(numeric)
          ? numeric
          : 0;
      });

  const left = normalize(leftVersion);
  const right = normalize(rightVersion);

  for (let index = 0; index < 3; index += 1) {
    const difference =
      (left[index] || 0) -
      (right[index] || 0);

    if (difference !== 0) {
      return difference;
    }
  }

  return 0;
}

function registerInstalledTextModel(
  queueItem
) {
  const registry =
    readInstalledTextModels();

  const existingIndex =
    registry.models.findIndex(
      (model) =>
        model.modelId === queueItem.modelId &&
        model.version === queueItem.version &&
        model.variantId === queueItem.variantId
    );

  const installedRecord = {
    id:
      `${queueItem.modelId}@${queueItem.version}:${queueItem.variantId}`,
    modelId: queueItem.modelId,
    modelName: queueItem.modelName,
    publisher: queueItem.publisher,
    version: queueItem.version,
    variantId: queueItem.variantId,
    quantization: queueItem.quantization,
    format: queueItem.format,
    runtime: queueItem.runtime,
    installedPath: queueItem.installedPath,
    checksum: queueItem.checksum,
    installedAt:
      queueItem.completedAt ||
      new Date().toISOString(),
    active: false,
    rollbackAvailable: false,
  };

  if (existingIndex >= 0) {
    registry.models[existingIndex] = {
      ...registry.models[existingIndex],
      ...installedRecord,
    };
  } else {
    const olderVersions =
      registry.models.filter(
        (model) =>
          model.modelId === queueItem.modelId &&
          model.variantId === queueItem.variantId
      );

    installedRecord.rollbackAvailable =
      olderVersions.length > 0;

    registry.models.push(
      installedRecord
    );

    for (const olderModel of olderVersions) {
      olderModel.rollbackAvailable = true;
    }
  }

  writeInstalledTextModels(registry);

  return installedRecord;
}

function buildTextModelUpdateStatus() {
  const catalog =
    readTextModelCatalog();

  const registry =
    readInstalledTextModels();

  const models = catalog.models.map(
    (catalogModel) => {
      const installedVersions =
        registry.models
          .filter(
            (installedModel) =>
              installedModel.modelId ===
              catalogModel.id
          )
          .sort(
            (left, right) =>
              compareSemanticVersions(
                right.version,
                left.version
              )
          );

      const latestInstalled =
        installedVersions[0] || null;

      const updateAvailable =
        Boolean(latestInstalled) &&
        compareSemanticVersions(
          catalogModel.version,
          latestInstalled.version
        ) > 0;

      return {
        modelId: catalogModel.id,
        modelName:
          catalogModel.name?.th ||
          catalogModel.name?.en ||
          catalogModel.id,
        category:
          catalogModel.category ||
          "official",
        installed:
          installedVersions.length > 0,
        installedVersion:
          latestInstalled?.version || null,
        installedVariantId:
          latestInstalled?.variantId || null,
        latestVersion:
          catalogModel.version,
        recommendedVariant:
          catalogModel.recommendedVariant,
        updateAvailable,
        rollbackAvailable:
          installedVersions.length > 1 ||
          installedVersions.some(
            (model) =>
              model.rollbackAvailable === true
          ),
        installedVersions,
        updateChannel:
          catalogModel.updateChannel || null,
      };
    }
  );

  return {
    ok: true,
    checkedAt:
      new Date().toISOString(),
    automaticCheckIntervalHours:
      Number(
        readTextModelPolicy()
          .updatePolicy
          ?.automaticCheckIntervalHours
      ) || 24,
    summary: {
      catalogModels: models.length,
      installedModels:
        models.filter(
          (model) => model.installed
        ).length,
      updatesAvailable:
        models.filter(
          (model) => model.updateAvailable
        ).length,
      rollbackAvailable:
        models.filter(
          (model) =>
            model.rollbackAvailable
        ).length,
    },
    models,
  };
}

function getTextModelUpdateStatus(
  modelId
) {
  return (
    buildTextModelUpdateStatus()
      .models
      .find(
        (model) =>
          model.modelId === modelId
      ) || null
  );
}


// LUKE_AI_TEXT_MODEL_HARDWARE_COMPATIBILITY_V3
const textModelHardwareOs = require("node:os");

function getTextModelHardwareProfile() {
  const testTotalRam =
    Number(
      process.env
        .LUKE_AI_TEST_TOTAL_RAM_BYTES
    );

  const testAvailableRam =
    Number(
      process.env
        .LUKE_AI_TEST_AVAILABLE_RAM_BYTES
    );

  const testFreeStorage =
    Number(
      process.env
        .LUKE_AI_TEST_FREE_STORAGE_BYTES
    );

  const totalRamBytes =
    process.env.NODE_ENV === "test" &&
    Number.isFinite(testTotalRam)
      ? testTotalRam
      : textModelHardwareOs.totalmem();

  const availableRamBytes =
    process.env.NODE_ENV === "test" &&
    Number.isFinite(testAvailableRam)
      ? testAvailableRam
      : textModelHardwareOs.freemem();

  const storage =
    typeof resolveRuntimeStorageDirectory ===
      "function"
      ? resolveRuntimeStorageDirectory({
          create: true,
          createFallback: true,
        })
      : null;

  const selectedStorage =
    storage?.usingFallback
      ? storage.fallback
      : storage?.external;

  const freeStorageCandidate =
    process.env.NODE_ENV === "test" &&
    Number.isFinite(testFreeStorage)
      ? testFreeStorage
      : Number(
          selectedStorage?.freeBytes
        );

  return {
    platform: process.platform,
    architecture: process.arch,
    appleSilicon:
      process.platform === "darwin" &&
      process.arch === "arm64",
    cpuCount:
      textModelHardwareOs.cpus()?.length ||
      1,
    totalRamBytes,
    availableRamBytes,
    selectedStorageDirectory:
      storage?.selectedDirectory || null,
    usingStorageFallback:
      storage?.usingFallback === true,
    freeStorageBytes:
      Number.isFinite(
        freeStorageCandidate
      )
        ? freeStorageCandidate
        : null,
  };
}

function getTextModelQuantizationRank(
  quantization
) {
  const value =
    String(quantization || "")
      .toUpperCase();

  if (value.startsWith("Q8")) {
    return 80;
  }

  if (value.startsWith("Q6")) {
    return 60;
  }

  if (value.startsWith("Q5")) {
    return 50;
  }

  if (value.startsWith("Q4")) {
    return 40;
  }

  if (value.startsWith("Q3")) {
    return 30;
  }

  return 10;
}

function evaluateTextModelHardwareVariant(
  variant,
  hardware
) {
  const sizeBytes =
    Number(variant.sizeBytes) || 0;

  const minimumRamBytes =
    Number(
      variant.minimumRamBytes
    ) ||
    Math.ceil(sizeBytes * 1.4);

  const recommendedRamBytes =
    Number(
      variant.recommendedRamBytes
    ) ||
    Math.ceil(sizeBytes * 2);

  const reserveBytes =
    Math.max(
      10 * 1024 ** 3,
      Math.ceil(sizeBytes * 0.25)
    );

  const requiredStorageBytes =
    sizeBytes + reserveBytes;

  const totalRamCompatible =
    hardware.totalRamBytes >=
    minimumRamBytes;

  const availableRamCompatible =
    hardware.availableRamBytes >=
    Math.min(
      minimumRamBytes,
      Math.floor(
        hardware.totalRamBytes * 0.75
      )
    );

  const storageCompatible =
    hardware.freeStorageBytes == null ||
    hardware.freeStorageBytes >=
    requiredStorageBytes;

  const reasons = [];

  if (!totalRamCompatible) {
    reasons.push(
      "total-ram-below-minimum"
    );
  }

  if (!availableRamCompatible) {
    reasons.push(
      "available-ram-too-low"
    );
  }

  if (!storageCompatible) {
    reasons.push(
      "insufficient-storage"
    );
  }

  let compatibility = "incompatible";
  let score = 0;

  if (
    totalRamCompatible &&
    availableRamCompatible &&
    storageCompatible
  ) {
    const fullyRecommended =
      hardware.totalRamBytes >=
      recommendedRamBytes;

    compatibility =
      fullyRecommended
        ? "recommended"
        : "compatible";

    score =
      getTextModelQuantizationRank(
        variant.quantization
      ) +
      (
        fullyRecommended
          ? 100
          : 0
      );
  }

  return {
    id: variant.id,
    quantization:
      variant.quantization,
    filename:
      variant.filename,
    sizeBytes,
    minimumRamBytes,
    recommendedRamBytes,
    requiredStorageBytes,
    compatibility,
    recommended:
      compatibility === "recommended",
    downloadable:
      totalRamCompatible &&
      storageCompatible,
    reasons,
    score,
  };
}

function buildTextModelHardwareCompatibility() {
  const hardware =
    getTextModelHardwareProfile();

  const catalog =
    readTextModelCatalog();

  const models =
    catalog.models.map((model) => {
      const variants =
        (model.variants || [])
          .map(
            (variant) =>
              evaluateTextModelHardwareVariant(
                variant,
                hardware
              )
          )
          .sort(
            (left, right) =>
              right.score - left.score
          );

      const recommendation =
        variants.find(
          (variant) =>
            variant.compatibility ===
            "recommended"
        ) ||
        variants.find(
          (variant) =>
            variant.compatibility ===
            "compatible"
        ) ||
        null;

      return {
        modelId: model.id,
        modelName:
          model.name?.th ||
          model.name?.en ||
          model.id,
        compatible:
          Boolean(recommendation),
        recommendedVariantId:
          recommendation?.id || null,
        recommendedQuantization:
          recommendation?.quantization ||
          null,
        variants,
      };
    });

  return {
    ok: true,
    checkedAt:
      new Date().toISOString(),
    hardware,
    summary: {
      modelCount: models.length,
      compatibleModelCount:
        models.filter(
          (model) => model.compatible
        ).length,
      incompatibleModelCount:
        models.filter(
          (model) => !model.compatible
        ).length,
    },
    models,
  };
}

function getTextModelHardwareRecommendation(
  modelId
) {
  return (
    buildTextModelHardwareCompatibility()
      .models
      .find(
        (model) =>
          model.modelId === modelId
      ) ||
    null
  );
}


// LUKE_AI_PERSISTENT_TEXT_CHAT_V1
//
// The conversation archive — the user's own chat history, kept on the external
// disk with everything else this app writes.
//
// The override exists so a test can aim the server at a throwaway file instead.
// test-persistent-text-chat.cjs used to read this file into memory, overwrite
// it with an empty store, run the server against it, and write the original
// back in a `finally`. A `finally` does not run on SIGKILL, so one interrupted
// run — a killed sandbox, a timeout, a power cut — left the user's entire
// history replaced by an empty one, with no copy anywhere.
const textChatStorePath =
  process.env.LUKE_TEXT_CHAT_STORE
    ? path.resolve(
        process.env.LUKE_TEXT_CHAT_STORE
      )
    : path.join(
        ROOT,
        "app",
        "runtime-state",
        "text-chat",
        "conversations.json"
      );

function createInitialTextChatStore() {
  return {
    schemaVersion: 1,
    updatedAt: null,
    lastOpenedConversationId: null,
    conversations: [],
  };
}

function readTextChatStore() {
  if (!fs.existsSync(textChatStorePath)) {
    const initialStore =
      createInitialTextChatStore();

    writeJsonFileAtomic(
      textChatStorePath,
      initialStore
    );

    return initialStore;
  }

  const store = readJsonFileStrict(
    textChatStorePath,
    "Text chat conversation store"
  );

  if (!Array.isArray(store.conversations)) {
    throw new Error(
      "Text chat conversation store is invalid."
    );
  }

  return store;
}

function writeTextChatStore(store) {
  store.updatedAt =
    new Date().toISOString();

  writeJsonFileAtomic(
    textChatStorePath,
    store
  );
}

function createTextChatId(prefix) {
  return (
    `${prefix}-${Date.now()}-` +
    Math.random()
      .toString(16)
      .slice(2, 10)
  );
}

function normalizeTextChatTitle(value) {
  const title =
    String(value || "")
      .replace(/\s+/g, " ")
      .trim();

  if (!title) {
    return "บทสนทนาใหม่";
  }

  return title.slice(0, 80);
}

function generateConversationTitle(message) {
  return normalizeTextChatTitle(
    String(message || "")
      .replace(/\n+/g, " ")
      .slice(0, 60)
  );
}

function findTextChatConversation(
  store,
  conversationId
) {
  return store.conversations.find(
    (conversation) =>
      conversation.id === conversationId
  ) || null;
}

function createTextChatConversation({
  title,
  modelId = null,
  systemPrompt = "",
} = {}) {
  const store =
    readTextChatStore();

  const now =
    new Date().toISOString();

  const conversation = {
    id:
      createTextChatId("conversation"),
    title:
      normalizeTextChatTitle(title),
    createdAt: now,
    updatedAt: now,
    pinned: false,
    archived: false,
    modelId,
    systemPrompt:
      String(systemPrompt || ""),
    settings: {
      temperature: 0.7,
      contextLength: null,
    },
    memory: {
      summary: "",
      facts: [],
      lastCompactedAt: null,
    },
    messages: [],
  };

  store.conversations.unshift(
    conversation
  );

  store.lastOpenedConversationId =
    conversation.id;

  writeTextChatStore(store);

  return conversation;
}

function appendTextChatMessage(
  conversationId,
  {
    role,
    content,
    modelId = null,
    metadata = {},
  }
) {
  const allowedRoles =
    new Set([
      "user",
      "assistant",
      "system",
      "tool",
    ]);

  if (!allowedRoles.has(role)) {
    const error = new Error(
      "Invalid chat message role."
    );

    error.statusCode = 400;
    throw error;
  }

  const normalizedContent =
    String(content || "").trim();

  if (!normalizedContent) {
    const error = new Error(
      "Chat message content is required."
    );

    error.statusCode = 400;
    throw error;
  }

  const store =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  const now =
    new Date().toISOString();

  const message = {
    id:
      createTextChatId("message"),
    role,
    content:
      normalizedContent,
    modelId,
    createdAt: now,
    metadata:
      metadata &&
      typeof metadata === "object"
        ? metadata
        : {},
  };

  conversation.messages.push(
    message
  );

  if (
    conversation.title ===
      "บทสนทนาใหม่" &&
    role === "user"
  ) {
    conversation.title =
      generateConversationTitle(
        normalizedContent
      );
  }

  conversation.updatedAt = now;

  store.lastOpenedConversationId =
    conversation.id;

  writeTextChatStore(store);

  setImmediate(() => {
    autoOptimizeTextChatConversation(
      conversation.id
    );
  });

  return {
    conversation,
    message,
  };
}

function updateTextChatConversation(
  conversationId,
  updates = {}
) {
  const store =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  if (
    Object.prototype.hasOwnProperty.call(
      updates,
      "title"
    )
  ) {
    conversation.title =
      normalizeTextChatTitle(
        updates.title
      );
  }

  if (
    Object.prototype.hasOwnProperty.call(
      updates,
      "pinned"
    )
  ) {
    conversation.pinned =
      updates.pinned === true;
  }

  if (
    Object.prototype.hasOwnProperty.call(
      updates,
      "archived"
    )
  ) {
    conversation.archived =
      updates.archived === true;
  }

  if (
    Object.prototype.hasOwnProperty.call(
      updates,
      "modelId"
    )
  ) {
    conversation.modelId =
      updates.modelId || null;
  }

  if (
    Object.prototype.hasOwnProperty.call(
      updates,
      "systemPrompt"
    )
  ) {
    conversation.systemPrompt =
      String(
        updates.systemPrompt || ""
      );
  }

  if (
    updates.settings &&
    typeof updates.settings === "object"
  ) {
    conversation.settings = {
      ...(conversation.settings || {}),
      ...updates.settings,
    };
  }

  conversation.updatedAt =
    new Date().toISOString();

  store.lastOpenedConversationId =
    conversation.id;

  writeTextChatStore(store);

  return conversation;
}

function deleteTextChatConversation(
  conversationId
) {
  const store =
    readTextChatStore();

  const index =
    store.conversations.findIndex(
      (conversation) =>
        conversation.id ===
        conversationId
    );

  if (index < 0) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  const [removed] =
    store.conversations.splice(
      index,
      1
    );

  if (
    store.lastOpenedConversationId ===
    conversationId
  ) {
    store.lastOpenedConversationId =
      store.conversations[0]?.id ||
      null;
  }

  writeTextChatStore(store);

  return removed;
}


// LUKE_AI_TEXT_CHAT_MEMORY_MANAGER_V1
const textChatMemoryPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "memory-policy.json"
);

function readTextChatMemoryPolicy() {
  return readJsonFileStrict(
    textChatMemoryPolicyPath,
    "Text chat memory policy"
  );
}

function estimateTextChatTokens(value) {
  const policy =
    readTextChatMemoryPolicy();

  const charactersPerToken =
    Number(
      policy.context
        ?.charactersPerEstimatedToken
    ) || 4;

  return Math.max(
    0,
    Math.ceil(
      String(value || "").length /
      charactersPerToken
    )
  );
}

function getConversationContextLimit(
  conversation
) {
  const policy =
    readTextChatMemoryPolicy();

  return (
    Number(
      conversation.settings
        ?.contextLength
    ) ||
    Number(
      policy.context
        ?.defaultContextTokens
    ) ||
    32768
  );
}

function calculateConversationContextStatus(
  conversation
) {
  const contextLimitTokens =
    getConversationContextLimit(
      conversation
    );

  const systemPromptTokens =
    estimateTextChatTokens(
      conversation.systemPrompt
    );

  const summaryTokens =
    estimateTextChatTokens(
      conversation.memory?.summary
    );

  const messageTokens =
    (conversation.messages || [])
      .reduce(
        (total, message) =>
          total +
          estimateTextChatTokens(
            message.content
          ) +
          8,
        0
      );

  const estimatedTokens =
    systemPromptTokens +
    summaryTokens +
    messageTokens;

  const usagePercent =
    contextLimitTokens > 0
      ? Math.min(
          999,
          Number(
            (
              estimatedTokens /
              contextLimitTokens *
              100
            ).toFixed(2)
          )
        )
      : 0;

  const policy =
    readTextChatMemoryPolicy();

  const summaryThreshold =
    Number(
      policy.context
        ?.summaryThresholdPercent
    ) || 80;

  const snapshotThreshold =
    Number(
      policy.context
        ?.snapshotThresholdPercent
    ) || 90;

  const refreshThreshold =
    Number(
      policy.context
        ?.sessionRefreshThresholdPercent
    ) || 95;

  let action = "none";

  if (usagePercent >= refreshThreshold) {
    action = "refresh";
  } else if (
    usagePercent >= snapshotThreshold
  ) {
    action = "snapshot";
  } else if (
    usagePercent >= summaryThreshold
  ) {
    action = "summarize";
  }

  return {
    contextLimitTokens,
    estimatedTokens,
    usagePercent,
    remainingTokens:
      Math.max(
        0,
        contextLimitTokens -
        estimatedTokens
      ),
    action,
    thresholds: {
      summary: summaryThreshold,
      snapshot: snapshotThreshold,
      refresh: refreshThreshold,
    },
  };
}

function getTextChatRamStatus() {
  const os =
    require("node:os");

  const policy =
    readTextChatMemoryPolicy();

  const testTotal =
    Number(
      process.env
        .LUKE_AI_TEST_TOTAL_RAM_BYTES
    );

  const testFree =
    Number(
      process.env
        .LUKE_AI_TEST_FREE_RAM_BYTES
    );

  const totalBytes =
    process.env.NODE_ENV === "test" &&
    Number.isFinite(testTotal)
      ? testTotal
      : os.totalmem();

  const freeBytes =
    process.env.NODE_ENV === "test" &&
    Number.isFinite(testFree)
      ? testFree
      : os.freemem();

  const usedBytes =
    Math.max(
      0,
      totalBytes - freeBytes
    );

  const usedPercent =
    totalBytes > 0
      ? Number(
          (
            usedBytes /
            totalBytes *
            100
          ).toFixed(2)
        )
      : 0;

  const prepareThreshold =
    Number(
      policy.ram
        ?.prepareRefreshAtUsedPercent
    ) || 85;

  const refreshThreshold =
    Number(
      policy.ram
        ?.refreshAtUsedPercent
    ) || 92;

  const emergencyThreshold =
    Number(
      policy.ram
        ?.emergencyRefreshAtUsedPercent
    ) || 95;

  const minimumFreeBytes =
    Number(
      policy.ram
        ?.minimumFreeBytes
    ) ||
    1024 ** 3;

  let action = "none";

  if (
    usedPercent >= emergencyThreshold ||
    freeBytes < minimumFreeBytes
  ) {
    action = "emergency-refresh";
  } else if (
    usedPercent >= refreshThreshold
  ) {
    action = "refresh";
  } else if (
    usedPercent >= prepareThreshold
  ) {
    action = "prepare";
  }

  return {
    totalBytes,
    freeBytes,
    usedBytes,
    usedPercent,
    action,
    thresholds: {
      prepare: prepareThreshold,
      refresh: refreshThreshold,
      emergency: emergencyThreshold,
    },
  };
}

function uniqueMemoryValues(values) {
  return [
    ...new Set(
      values
        .map(
          (value) =>
            String(value || "")
              .replace(/\s+/g, " ")
              .trim()
        )
        .filter(Boolean)
    ),
  ];
}

function extractConversationMemory(
  conversation
) {
  const messages =
    conversation.messages || [];

  const userMessages =
    messages.filter(
      (message) =>
        message.role === "user"
    );

  const assistantMessages =
    messages.filter(
      (message) =>
        message.role === "assistant"
    );

  const facts = [];
  const decisions = [];
  const tasks = [];

  const factPatterns = [
    /(?:จำไว้ว่า|ข้อมูลคือ|ข้อเท็จจริง|ชื่อ|ต้องการ|ใช้|เก็บไว้)[\s:：]*(.+)/i,
  ];

  const decisionPatterns = [
    /(?:ตกลง|สรุปว่า|เลือก|ตัดสินใจ|ตามนี้|ให้ใช้)[\s:：]*(.+)/i,
  ];

  const taskPatterns = [
    /(?:ต้องทำ|ขั้นต่อไป|ต่อไป|อย่าลืม|เพิ่ม|แก้ไข|พัฒนา)[\s:：]*(.+)/i,
  ];

  for (const message of messages) {
    const content =
      String(message.content || "");

    for (const pattern of factPatterns) {
      const match =
        content.match(pattern);

      if (match?.[1]) {
        facts.push(
          match[1].slice(0, 500)
        );
      }
    }

    for (const pattern of decisionPatterns) {
      const match =
        content.match(pattern);

      if (match?.[1]) {
        decisions.push(
          match[1].slice(0, 500)
        );
      }
    }

    for (const pattern of taskPatterns) {
      const match =
        content.match(pattern);

      if (match?.[1]) {
        tasks.push(
          match[1].slice(0, 500)
        );
      }
    }
  }

  const latestUserMessages =
    userMessages
      .slice(-5)
      .map(
        (message) =>
          message.content
      );

  const latestAssistantMessages =
    assistantMessages
      .slice(-3)
      .map(
        (message) =>
          message.content
      );

  return {
    facts:
      uniqueMemoryValues(facts)
        .slice(-100),
    decisions:
      uniqueMemoryValues(decisions)
        .slice(-100),
    tasks:
      uniqueMemoryValues(tasks)
        .slice(-100),
    latestUserMessages,
    latestAssistantMessages,
  };
}

function buildConversationSummary(
  conversation
) {
  const policy =
    readTextChatMemoryPolicy();

  const extracted =
    extractConversationMemory(
      conversation
    );

  const parts = [
    `หัวข้อ: ${conversation.title}`,
  ];

  if (extracted.facts.length) {
    parts.push(
      "ข้อเท็จจริงสำคัญ:\n" +
      extracted.facts
        .map(
          (value) => `- ${value}`
        )
        .join("\n")
    );
  }

  if (extracted.decisions.length) {
    parts.push(
      "การตัดสินใจ:\n" +
      extracted.decisions
        .map(
          (value) => `- ${value}`
        )
        .join("\n")
    );
  }

  if (extracted.tasks.length) {
    parts.push(
      "สิ่งที่ต้องทำต่อ:\n" +
      extracted.tasks
        .map(
          (value) => `- ${value}`
        )
        .join("\n")
    );
  }

  if (
    extracted
      .latestUserMessages
      .length
  ) {
    parts.push(
      "ข้อความล่าสุดของผู้ใช้:\n" +
      extracted
        .latestUserMessages
        .map(
          (value) =>
            `- ${String(value).slice(0, 1000)}`
        )
        .join("\n")
    );
  }

  const maximumCharacters =
    Number(
      policy.memory
        ?.maximumSummaryCharacters
    ) || 12000;

  return {
    summary:
      parts
        .join("\n\n")
        .slice(
          0,
          maximumCharacters
        ),
    facts:
      extracted.facts,
    decisions:
      extracted.decisions,
    tasks:
      extracted.tasks,
  };
}

function createConversationMemorySnapshot(
  conversation,
  reason
) {
  const built =
    buildConversationSummary(
      conversation
    );

  const now =
    new Date().toISOString();

  const snapshot = {
    id:
      createTextChatId(
        "memory-snapshot"
      ),
    createdAt: now,
    reason,
    conversationId:
      conversation.id,
    messageCount:
      conversation.messages?.length ||
      0,
    summary:
      built.summary,
    facts:
      built.facts,
    decisions:
      built.decisions,
    tasks:
      built.tasks,
    settings: {
      modelId:
        conversation.modelId ||
        null,
      systemPrompt:
        conversation.systemPrompt ||
        "",
      generationSettings: {
        ...(conversation.settings || {}),
      },
    },
  };

  conversation.memory = {
    ...(conversation.memory || {}),
    summary:
      built.summary,
    facts:
      built.facts,
    decisions:
      built.decisions,
    tasks:
      built.tasks,
    lastCompactedAt: now,
    latestSnapshotId:
      snapshot.id,
    snapshots: [
      ...(
        conversation.memory
          ?.snapshots || []
      ),
      snapshot,
    ].slice(-20),
  };

  return snapshot;
}

function refreshConversationSession(
  conversation,
  reason
) {
  const snapshot =
    createConversationMemorySnapshot(
      conversation,
      reason
    );

  const policy =
    readTextChatMemoryPolicy();

  const recentMessageCount =
    Number(
      policy.context
        ?.recentMessagesToPreserve
    ) || 20;

  const previousSessionId =
    conversation.session?.id ||
    null;

  const nextSessionId =
    createTextChatId(
      "chat-session"
    );

  conversation.session = {
    id: nextSessionId,
    previousSessionId,
    refreshedAt:
      new Date().toISOString(),
    refreshCount:
      Number(
        conversation.session
          ?.refreshCount
      ) + 1 || 1,
    refreshReason: reason,
    memorySnapshotId:
      snapshot.id,
    restoreContext: {
      summary:
        conversation.memory.summary,
      facts:
        conversation.memory.facts,
      decisions:
        conversation.memory.decisions,
      tasks:
        conversation.memory.tasks,
      recentMessages:
        (
          conversation.messages || []
        ).slice(
          -recentMessageCount
        ),
    },
  };

  return {
    snapshot,
    session:
      conversation.session,
  };
}

function optimizeTextChatConversation(
  conversationId,
  {
    force = false,
    reason = "automatic",
  } = {}
) {
  const store =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  const context =
    calculateConversationContextStatus(
      conversation
    );

  const ram =
    getTextChatRamStatus();

  let action =
    force
      ? "refresh"
      : context.action;

  if (
    [
      "refresh",
      "emergency-refresh",
    ].includes(ram.action)
  ) {
    action = "refresh";
  } else if (
    ram.action === "prepare" &&
    action === "none"
  ) {
    action = "summarize";
  }

  let snapshot = null;
  let session = null;

  if (action === "summarize") {
    const built =
      buildConversationSummary(
        conversation
      );

    conversation.memory = {
      ...(conversation.memory || {}),
      summary:
        built.summary,
      facts:
        built.facts,
      decisions:
        built.decisions,
      tasks:
        built.tasks,
      lastCompactedAt:
        new Date().toISOString(),
    };
  }

  if (action === "snapshot") {
    snapshot =
      createConversationMemorySnapshot(
        conversation,
        reason
      );
  }

  if (action === "refresh") {
    const refreshed =
      refreshConversationSession(
        conversation,
        reason
      );

    snapshot =
      refreshed.snapshot;

    session =
      refreshed.session;
  }

  conversation.updatedAt =
    new Date().toISOString();

  store.lastOpenedConversationId =
    conversation.id;

  writeTextChatStore(store);

  return {
    conversation,
    action,
    context:
      calculateConversationContextStatus(
        conversation
      ),
    ram,
    snapshot,
    session,
  };
}

function getTextChatMemoryStatus(
  conversationId
) {
  const store =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  return {
    conversationId,
    context:
      calculateConversationContextStatus(
        conversation
      ),
    ram:
      getTextChatRamStatus(),
    memory: {
      hasSummary:
        Boolean(
          conversation.memory
            ?.summary
        ),
      factCount:
        conversation.memory
          ?.facts?.length || 0,
      decisionCount:
        conversation.memory
          ?.decisions?.length || 0,
      taskCount:
        conversation.memory
          ?.tasks?.length || 0,
      snapshotCount:
        conversation.memory
          ?.snapshots?.length || 0,
      lastCompactedAt:
        conversation.memory
          ?.lastCompactedAt ||
        null,
    },
    session: {
      id:
        conversation.session?.id ||
        null,
      refreshCount:
        conversation.session
          ?.refreshCount || 0,
      refreshedAt:
        conversation.session
          ?.refreshedAt || null,
      refreshReason:
        conversation.session
          ?.refreshReason || null,
    },
  };
}

function autoOptimizeTextChatConversation(
  conversationId
) {
  try {
    return optimizeTextChatConversation(
      conversationId,
      {
        force: false,
        reason:
          "automatic-threshold",
      }
    );
  } catch (error) {
    console.error(
      "[text-chat] Memory optimization failed:",
      error instanceof Error
        ? error.message
        : String(error)
    );

    return null;
  }
}


// LUKE_AI_TEXT_RUNTIME_SESSION_REFRESH_V1
const textRuntimeSessionPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "runtime-session-policy.json"
);

const textRuntimeSessionState = new Map();

function readTextRuntimeSessionPolicy() {
  return readJsonFileStrict(
    textRuntimeSessionPolicyPath,
    "Text runtime session policy"
  );
}

function getTextRuntimeBaseUrl() {
  const policy =
    readTextRuntimeSessionPolicy();

  return String(
    process.env
      .LUKE_AI_TEXT_RUNTIME_BASE_URL ||
    policy.runtime?.baseUrl ||
    "http://127.0.0.1:10086"
  ).replace(/\/+$/, "");
}

function buildTextRuntimeUrl(pathname) {
  const normalizedPath =
    String(pathname || "")
      .startsWith("/")
      ? String(pathname)
      : `/${String(pathname || "")}`;

  return (
    getTextRuntimeBaseUrl() +
    normalizedPath
  );
}

async function requestTextRuntime(
  pathname,
  {
    method = "GET",
    body = undefined,
    timeoutMs = null,
  } = {}
) {
  const policy =
    readTextRuntimeSessionPolicy();

  const controller =
    new AbortController();

  const effectiveTimeout =
    Number(timeoutMs) ||
    Number(
      policy.runtime
        ?.requestTimeoutMs
    ) ||
    15000;

  const timer =
    setTimeout(
      () => controller.abort(),
      effectiveTimeout
    );

  try {
    const response =
      await fetch(
        buildTextRuntimeUrl(pathname),
        {
          method,
          headers: {
            "content-type":
              "application/json",
          },
          body:
            body === undefined
              ? undefined
              : JSON.stringify(body),
          signal:
            controller.signal,
        }
      );

    const responseText =
      await response.text();

    let data = null;

    if (responseText) {
      try {
        data =
          JSON.parse(responseText);
      } catch {
        data = {
          raw: responseText,
        };
      }
    }

    if (!response.ok) {
      const error = new Error(
        data?.error ||
        data?.message ||
        `Text runtime HTTP ${response.status}`
      );

      error.statusCode =
        response.status;

      error.runtimeData = data;
      throw error;
    }

    return {
      ok: true,
      status:
        response.status,
      data,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function getTextRuntimeHealth() {
  const policy =
    readTextRuntimeSessionPolicy();

  try {
    const result =
      await requestTextRuntime(
        policy.runtime
          ?.healthPath ||
        "/health"
      );

    return {
      reachable: true,
      healthy: true,
      response:
        result.data,
    };
  } catch (error) {
    return {
      reachable: false,
      healthy: false,
      error:
        error instanceof Error
          ? error.message
          : String(error),
    };
  }
}

function formatRestorePromptSection(
  heading,
  values
) {
  const items =
    Array.isArray(values)
      ? values
          .map(
            (value) =>
              String(value || "")
                .trim()
          )
          .filter(Boolean)
      : [];

  if (!items.length) {
    return "";
  }

  return (
    `${heading}:\n` +
    items
      .map(
        (value) =>
          `- ${value}`
      )
      .join("\n")
  );
}

function buildConversationRestorePrompt(
  conversation
) {
  const policy =
    readTextRuntimeSessionPolicy();

  const restorePolicy =
    policy.restorePrompt || {};

  const memory =
    conversation.memory || {};

  const restoreContext =
    conversation.session
      ?.restoreContext || {};

  const sections = [];

  sections.push(
    "คุณกำลังดำเนินบทสนทนาเดิมต่อจากเซสชันก่อนหน้า"
  );

  sections.push(
    `Conversation ID: ${conversation.id}`
  );

  sections.push(
    `ชื่อบทสนทนา: ${conversation.title}`
  );

  if (
    restorePolicy
      .includeSystemPrompt !== false &&
    conversation.systemPrompt
  ) {
    sections.push(
      "System Prompt เดิม:\n" +
      conversation.systemPrompt
    );
  }

  if (
    restorePolicy
      .includeSummary !== false &&
    (
      restoreContext.summary ||
      memory.summary
    )
  ) {
    sections.push(
      "สรุปบริบทก่อนหน้า:\n" +
      (
        restoreContext.summary ||
        memory.summary
      )
    );
  }

  if (
    restorePolicy
      .includeFacts !== false
  ) {
    const section =
      formatRestorePromptSection(
        "ข้อเท็จจริงที่ต้องจำ",
        restoreContext.facts ||
        memory.facts
      );

    if (section) {
      sections.push(section);
    }
  }

  if (
    restorePolicy
      .includeDecisions !== false
  ) {
    const section =
      formatRestorePromptSection(
        "การตัดสินใจที่ตกลงแล้ว",
        restoreContext.decisions ||
        memory.decisions
      );

    if (section) {
      sections.push(section);
    }
  }

  if (
    restorePolicy
      .includeTasks !== false
  ) {
    const section =
      formatRestorePromptSection(
        "งานที่ต้องดำเนินการต่อ",
        restoreContext.tasks ||
        memory.tasks
      );

    if (section) {
      sections.push(section);
    }
  }

  if (
    restorePolicy
      .includeRecentMessages !== false
  ) {
    const maximumRecentMessages =
      Number(
        restorePolicy
          .maximumRecentMessages
      ) || 20;

    const recentMessages =
      (
        restoreContext.recentMessages ||
        conversation.messages ||
        []
      ).slice(
        -maximumRecentMessages
      );

    if (recentMessages.length) {
      sections.push(
        "ข้อความล่าสุด:\n" +
        recentMessages
          .map(
            (message) =>
              `[${message.role}] ${message.content}`
          )
          .join("\n")
      );
    }
  }

  sections.push(
    "ตอบต่อเนื่องจากบริบทนี้ โดยไม่เริ่มบทสนทนาใหม่และไม่ถามข้อมูลที่มีอยู่แล้วซ้ำ"
  );

  const maximumCharacters =
    Number(
      restorePolicy
        .maximumPromptCharacters
    ) || 32000;

  return sections
    .filter(Boolean)
    .join("\n\n")
    .slice(
      0,
      maximumCharacters
    );
}

function getTextRuntimeModelLoadPayload(
  conversation,
  restorePrompt
) {
  const activeModelId =
    conversation.modelId ||
    readInstalledTextModels()
      .activeModelId ||
    null;

  const installedRegistry =
    readInstalledTextModels();

  const installedModel =
    installedRegistry.models
      .filter(
        (model) =>
          !activeModelId ||
          model.modelId ===
          activeModelId
      )
      .sort(
        (left, right) =>
          new Date(
            right.installedAt || 0
          ).getTime() -
          new Date(
            left.installedAt || 0
          ).getTime()
      )[0] ||
    null;

  return {
    modelId:
      activeModelId ||
      installedModel?.modelId ||
      null,
    modelPath:
      installedModel
        ?.installedPath ||
      null,
    runtime:
      installedModel?.runtime ||
      "llama.cpp",
    variantId:
      installedModel
        ?.variantId ||
      null,
    quantization:
      installedModel
        ?.quantization ||
      null,
    contextLength:
      getConversationContextLimit(
        conversation
      ),
    systemPrompt:
      restorePrompt,
    conversationId:
      conversation.id,
    sessionId:
      conversation.session?.id ||
      null,
  };
}

async function unloadTextRuntimeModel(
  conversation
) {
  const policy =
    readTextRuntimeSessionPolicy();

  return requestTextRuntime(
    policy.runtime
      ?.unloadPath ||
    "/v1/models/unload",
    {
      method: "POST",
      body: {
        conversationId:
          conversation.id,
        modelId:
          conversation.modelId ||
          null,
      },
    }
  );
}

// LUKE_AI_JSON_OUTPUT_CORE_COMMANDS_V1
function normalizeLlmJsonSchemaName(value) {
  const name = String(value || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);

  return name || "luke_json_output";
}

function isLlmResponseFormatObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function hasLlmResponseFormatSchemaField(value) {
  return isLlmResponseFormatObject(value) &&
    Object.prototype.hasOwnProperty.call(value, "schema");
}

function normalizeLlmResponseFormatType(value) {
  const type =
    String(value || "")
      .trim()
      .toLowerCase();

  return type === "json" ? "json_object" : type;
}

function normalizeLlmResponseFormat(value) {
  if (!value) {
    return undefined;
  }

  if (typeof value === "string") {
    const mode = normalizeLlmResponseFormatType(value);
    return mode ? { type: mode } : undefined;
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const type = normalizeLlmResponseFormatType(value.type);
  if (!type) {
    return undefined;
  }

  if (type === "json_schema") {
    const jsonSchema = isLlmResponseFormatObject(value.json_schema)
      ? value.json_schema
      : isLlmResponseFormatObject(value.jsonSchema)
        ? value.jsonSchema
        : {};
    const schema = isLlmResponseFormatObject(jsonSchema.schema)
      ? jsonSchema.schema
      : isLlmResponseFormatObject(value.schema)
        ? value.schema
        : isLlmResponseFormatObject(value.jsonSchema) &&
            !hasLlmResponseFormatSchemaField(value.jsonSchema)
          ? value.jsonSchema
          : null;
    if (!schema) {
      return undefined;
    }

    const schemaName =
      jsonSchema.name ||
      value.name ||
      value.schema_name ||
      value.schemaName ||
      value.json_schema_name ||
      value.jsonSchemaName ||
      jsonSchema.title ||
      value.title ||
      schema.name ||
      schema.title;

    return {
      type,
      json_schema: {
        name: normalizeLlmJsonSchemaName(schemaName),
        schema,
        strict: jsonSchema.strict !== false &&
          value.strict !== false &&
          value.schema_strict !== false &&
          value.schemaStrict !== false &&
          value.json_schema_strict !== false &&
          value.jsonSchemaStrict !== false,
      },
    };
  }

  return {
    ...value,
    type,
  };
}

function normalizeLlmResponseFormatCandidate(primary, fallback) {
  return normalizeLlmResponseFormat(primary) ||
    normalizeLlmResponseFormat(fallback);
}

async function loadTextRuntimeModel(
  conversation,
  restorePrompt
) {
  const policy =
    readTextRuntimeSessionPolicy();

  return requestTextRuntime(
    policy.runtime
      ?.loadPath ||
    "/v1/models/load",
    {
      method: "POST",
      timeoutMs:
        Number(
          policy.runtime
            ?.loadTimeoutMs
        ) ||
        120000,
      body:
        getTextRuntimeModelLoadPayload(
          conversation,
          restorePrompt
        ),
    }
  );
}

async function refreshTextRuntimeSession(
  conversationId,
  {
    forceMemoryRefresh = true,
    reason =
      "context-or-ram-threshold",
  } = {}
) {
  const store =
    readTextChatStore();

  let conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  if (forceMemoryRefresh) {
    optimizeTextChatConversation(
      conversationId,
      {
        force: true,
        reason,
      }
    );

    const refreshedStore =
      readTextChatStore();

    conversation =
      findTextChatConversation(
        refreshedStore,
        conversationId
      );
  }

  const restorePrompt =
    buildConversationRestorePrompt(
      conversation
    );

  const policy =
    readTextRuntimeSessionPolicy();

  const beforeHealth =
    policy.refresh
      ?.healthCheckBeforeRefresh ===
      false
      ? null
      : await getTextRuntimeHealth();

  const state = {
    conversationId,
    status: "preparing",
    startedAt:
      new Date().toISOString(),
    completedAt: null,
    reason,
    beforeHealth,
    unload: null,
    load: null,
    afterHealth: null,
    restorePromptCharacters:
      restorePrompt.length,
    runtimeOffline: false,
    error: null,
  };

  textRuntimeSessionState.set(
    conversationId,
    state
  );

  const runtimeReachable =
    beforeHealth?.reachable !==
    false;

  if (
    !runtimeReachable &&
    policy.runtime
      ?.allowOfflinePreparation ===
      true
  ) {
    state.status =
      "prepared-offline";

    state.runtimeOffline = true;

    state.completedAt =
      new Date().toISOString();

    textRuntimeSessionState.set(
      conversationId,
      state
    );

    return {
      ...state,
      restorePrompt,
      conversation,
    };
  }

  try {
    if (
      policy.refresh
        ?.unloadBeforeReload !==
        false
    ) {
      state.status =
        "unloading";

      state.unload =
        await unloadTextRuntimeModel(
          conversation
        );
    }

    state.status = "loading";

    state.load =
      await loadTextRuntimeModel(
        conversation,
        restorePrompt
      );

    if (
      policy.refresh
        ?.healthCheckAfterReload !==
        false
    ) {
      state.status =
        "verifying";

      state.afterHealth =
        await getTextRuntimeHealth();

      if (
        state.afterHealth
          ?.healthy !== true
      ) {
        throw new Error(
          "Text runtime did not become healthy after reload."
        );
      }
    }

    state.status = "ready";

    state.completedAt =
      new Date().toISOString();

    textRuntimeSessionState.set(
      conversationId,
      state
    );

    return {
      ...state,
      restorePrompt,
      conversation,
    };
  } catch (error) {
    state.status = "failed";

    state.completedAt =
      new Date().toISOString();

    state.error =
      error instanceof Error
        ? error.message
        : String(error);

    textRuntimeSessionState.set(
      conversationId,
      state
    );

    throw error;
  }
}

function getTextRuntimeSessionStatus(
  conversationId
) {
  return (
    textRuntimeSessionState.get(
      conversationId
    ) || {
      conversationId,
      status: "idle",
      startedAt: null,
      completedAt: null,
      runtimeOffline: false,
      error: null,
    }
  );
}


// LUKE_AI_TEXT_GENERATION_STREAMING_V1
const textGenerationPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "generation-policy.json"
);

const activeTextGenerations = new Map();

function readTextGenerationPolicy() {
  return readJsonFileStrict(
    textGenerationPolicyPath,
    "Text generation policy"
  );
}

function writeTextGenerationEvent(
  response,
  event,
  data
) {
  if (
    response.destroyed ||
    response.writableEnded
  ) {
    return;
  }

  response.write(
    `event: ${event}\n`
  );

  response.write(
    `data: ${JSON.stringify(data)}\n\n`
  );
}

function getTextGenerationMessages(
  conversation
) {
  const policy =
    readTextGenerationPolicy();

  const messages = [];

  if (
    policy.conversation
      ?.includeRestorePrompt !== false
  ) {
    const restorePrompt =
      buildConversationRestorePrompt(
        conversation
      );

    if (restorePrompt) {
      messages.push({
        role: "system",
        content: restorePrompt,
      });
    }
  } else if (
    conversation.systemPrompt
  ) {
    messages.push({
      role: "system",
      content:
        conversation.systemPrompt,
    });
  }

  if (
    policy.conversation
      ?.includeRecentMessages !== false
  ) {
    const maximumRecentMessages =
      Number(
        policy.conversation
          ?.maximumRecentMessages
      ) || 20;

    const recentMessages =
      (
        conversation.messages || []
      )
        .filter(
          (message) =>
            [
              "user",
              "assistant",
              "system",
            ].includes(message.role)
        )
        .slice(
          -maximumRecentMessages
        );

    for (const message of recentMessages) {
      messages.push({
        role: message.role,
        content: message.content,
      });
    }
  }

  return messages;
}

function getTextGenerationModelId(
  conversation
) {
  if (conversation.modelId) {
    return conversation.modelId;
  }

  try {
    const registry =
      readInstalledTextModels();

    if (registry.activeModelId) {
      return registry.activeModelId;
    }

    const latest =
      [...(registry.models || [])]
        .sort(
          (left, right) =>
            new Date(
              right.installedAt || 0
            ).getTime() -
            new Date(
              left.installedAt || 0
            ).getTime()
        )[0];

    return (
      latest?.modelId ||
      "local-model"
    );
  } catch {
    return "local-model";
  }
}

function createTextGenerationPayload(
  conversation,
  overrides = {}
) {
  const policy =
    readTextGenerationPolicy();
  const responseFormat =
    normalizeLlmResponseFormatCandidate(
      overrides.response_format,
      overrides.responseFormat
    );

  const payload = {
    model:
      overrides.modelId ||
      (
        overrides.autoRoute ===
          false
          ? getTextGenerationModelId(
              conversation
            )
          : (
              routeTextModel({
                prompt:
                  [...(
                    conversation.messages ||
                    []
                  )]
                    .reverse()
                    .find(
                      (message) =>
                        message.role ===
                        "user"
                    )
                    ?.content ||
                  "",
                conversationId:
                  conversation.id,
              })
                .selectedModel
                .modelId
            )
      ),
    messages:
      getTextGenerationMessages(
        conversation
      ),
    stream: true,
    temperature:
      Number(
        overrides.temperature ??
        conversation.settings
          ?.temperature ??
        policy.generation
          ?.temperature
      ) || 0.7,
    top_p:
      Number(
        overrides.topP ??
        policy.generation?.topP
      ) || 0.9,
    max_tokens:
      Number(
        overrides.maxTokens ??
        policy.generation
          ?.maxTokens
      ) || 2048,
    stop:
      Array.isArray(
        overrides.stop
      )
        ? overrides.stop
        : (
            policy.generation
              ?.stopSequences || []
          ),
  };

  if (responseFormat) {
    payload.response_format =
      responseFormat;
  }

  return payload;
}

function extractTextGenerationDelta(
  payload
) {
  if (!payload) {
    return "";
  }

  if (typeof payload === "string") {
    return payload;
  }

  const openAiDelta =
    payload.choices?.[0]
      ?.delta?.content;

  if (
    typeof openAiDelta ===
    "string"
  ) {
    return openAiDelta;
  }

  const openAiText =
    payload.choices?.[0]
      ?.text;

  if (
    typeof openAiText ===
    "string"
  ) {
    return openAiText;
  }

  if (
    typeof payload.content ===
    "string"
  ) {
    return payload.content;
  }

  if (
    typeof payload.token ===
    "string"
  ) {
    return payload.token;
  }

  if (
    typeof payload.response ===
    "string"
  ) {
    return payload.response;
  }

  return "";
}

function appendAssistantGenerationMessage(
  conversationId,
  content,
  {
    modelId = null,
    stopped = false,
    generationId = null,
  } = {}
) {
  const normalized =
    String(content || "").trim();

  if (!normalized) {
    return null;
  }

  return appendTextChatMessage(
    conversationId,
    {
      role: "assistant",
      content: normalized,
      modelId,
      metadata: {
        source:
          "text-runtime-stream",
        stopped,
        partial: stopped,
        generationId,
        autosaved: true,
      },
    }
  );
}

async function streamTextRuntimeGeneration(
  conversationId,
  response,
  options = {}
) {
  const policy =
    readTextGenerationPolicy();

  const store =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  if (
    policy.conversation
      ?.preventConcurrentGeneration !==
      false &&
    activeTextGenerations.has(
      conversationId
    )
  ) {
    const error = new Error(
      "A response is already being generated for this conversation."
    );

    error.statusCode = 409;
    throw error;
  }

  const controller =
    new AbortController();

  const generationId =
    createTextChatId(
      "generation"
    );

  const runtimePolicy =
    readTextRuntimeSessionPolicy();

  const generationPath =
    policy.runtime
      ?.generationPath ||
    "/v1/chat/completions";

  const timeoutMs =
    Number(
      policy.runtime
        ?.requestTimeoutMs
    ) || 300000;

  const timer =
    setTimeout(
      () => controller.abort(),
      timeoutMs
    );

  const state = {
    generationId,
    conversationId,
    controller,
    status: "starting",
    startedAt:
      new Date().toISOString(),
    completedAt: null,
    accumulatedText: "",
    modelId:
      getTextGenerationModelId(
        conversation
      ),
    stopped: false,
    error: null,
  };

  activeTextGenerations.set(
    conversationId,
    state
  );

  response.writeHead(
    200,
    {
      "content-type":
        "text/event-stream; charset=utf-8",
      "cache-control":
        "no-cache, no-transform",
      connection:
        "keep-alive",
      "x-accel-buffering":
        "no",
    }
  );

  response.flushHeaders?.();

  writeTextGenerationEvent(
    response,
    "start",
    {
      generationId,
      conversationId,
      modelId:
        state.modelId,
    }
  );

  try {
    state.status = "streaming";

    const runtimeResponse =
      await fetch(
        buildTextRuntimeUrl(
          generationPath
        ),
        {
          method: "POST",
          headers: {
            "content-type":
              "application/json",
            accept:
              "text/event-stream, application/json",
          },
          body: JSON.stringify(
            createTextGenerationPayload(
              conversation,
              options
            )
          ),
          signal:
            controller.signal,
        }
      );

    if (!runtimeResponse.ok) {
      const errorText =
        await runtimeResponse.text();

      throw new Error(
        errorText ||
        `Text runtime HTTP ${runtimeResponse.status}`
      );
    }

    if (!runtimeResponse.body) {
      throw new Error(
        "Text runtime returned no response body."
      );
    }

    const contentType =
      String(
        runtimeResponse.headers.get(
          "content-type"
        ) || ""
      ).toLowerCase();

    if (
      contentType.includes(
        "application/json"
      )
    ) {
      const payload =
        await runtimeResponse.json();

      const content =
        extractTextGenerationDelta(
          payload
        );

      if (content) {
        state.accumulatedText +=
          content;

        writeTextGenerationEvent(
          response,
          "delta",
          {
            generationId,
            content,
          }
        );
      }
    } else {
      const reader =
        runtimeResponse.body
          .getReader();

      const decoder =
        new TextDecoder();

      let buffer = "";

      while (true) {
        const result =
          await reader.read();

        if (result.done) {
          break;
        }

        buffer += decoder.decode(
          result.value,
          {
            stream: true,
          }
        );

        const lines =
          buffer.split(/\r?\n/);

        buffer =
          lines.pop() || "";

        for (const rawLine of lines) {
          const line =
            rawLine.trim();

          if (
            !line ||
            line.startsWith(":")
          ) {
            continue;
          }

          let serialized = line;

          if (
            serialized.startsWith(
              "data:"
            )
          ) {
            serialized =
              serialized
                .slice(5)
                .trim();
          }

          if (
            serialized === "[DONE]"
          ) {
            continue;
          }

          let payload = null;

          try {
            payload =
              JSON.parse(serialized);
          } catch {
            payload = serialized;
          }

          const content =
            extractTextGenerationDelta(
              payload
            );

          if (!content) {
            continue;
          }

          state.accumulatedText +=
            content;

          writeTextGenerationEvent(
            response,
            "delta",
            {
              generationId,
              content,
            }
          );
        }
      }

      const remaining =
        buffer.trim();

      if (
        remaining &&
        remaining !== "[DONE]"
      ) {
        const serialized =
          remaining.startsWith(
            "data:"
          )
            ? remaining
                .slice(5)
                .trim()
            : remaining;

        let payload = null;

        try {
          payload =
            JSON.parse(serialized);
        } catch {
          payload = serialized;
        }

        const content =
          extractTextGenerationDelta(
            payload
          );

        if (content) {
          state.accumulatedText +=
            content;

          writeTextGenerationEvent(
            response,
            "delta",
            {
              generationId,
              content,
            }
          );
        }
      }
    }

    state.status = "completed";

    state.completedAt =
      new Date().toISOString();

    let savedMessage = null;

    if (
      policy.generation
        ?.autosaveAssistantResponse !==
        false
    ) {
      const saved =
        appendAssistantGenerationMessage(
          conversationId,
          state.accumulatedText,
          {
            modelId:
              state.modelId,
            stopped: false,
            generationId,
          }
        );

      savedMessage =
        saved?.message || null;
    }

    writeTextGenerationEvent(
      response,
      "complete",
      {
        generationId,
        conversationId,
        content:
          state.accumulatedText,
        message:
          savedMessage,
        autosaved:
          Boolean(savedMessage),
      }
    );
  } catch (error) {
    const stopped =
      error?.name ===
        "AbortError" ||
      state.stopped === true;

    state.stopped = stopped;

    state.status =
      stopped
        ? "stopped"
        : "failed";

    state.completedAt =
      new Date().toISOString();

    state.error =
      stopped
        ? null
        : (
            error instanceof Error
              ? error.message
              : String(error)
          );

    let savedMessage = null;

    const minimumPartialCharacters =
      Number(
        policy.generation
          ?.minimumPartialResponseCharacters
      ) || 1;

    if (
      stopped &&
      policy.generation
        ?.savePartialResponseWhenStopped !==
        false &&
      state.accumulatedText
        .trim().length >=
        minimumPartialCharacters
    ) {
      const saved =
        appendAssistantGenerationMessage(
          conversationId,
          state.accumulatedText,
          {
            modelId:
              state.modelId,
            stopped: true,
            generationId,
          }
        );

      savedMessage =
        saved?.message || null;
    }

    if (stopped) {
      writeTextGenerationEvent(
        response,
        "stopped",
        {
          generationId,
          conversationId,
          content:
            state.accumulatedText,
          message:
            savedMessage,
          autosaved:
            Boolean(savedMessage),
        }
      );
    } else {
      writeTextGenerationEvent(
        response,
        "error",
        {
          generationId,
          conversationId,
          error:
            state.error,
        }
      );
    }
  } finally {
    clearTimeout(timer);

    activeTextGenerations.delete(
      conversationId
    );

    if (!response.writableEnded) {
      response.end();
    }
  }
}

function stopTextRuntimeGeneration(
  conversationId
) {
  const state =
    activeTextGenerations.get(
      conversationId
    );

  if (!state) {
    return {
      stopped: false,
      reason:
        "No active generation.",
    };
  }

  state.stopped = true;
  state.status = "stopping";
  state.controller.abort();

  return {
    stopped: true,
    generationId:
      state.generationId,
  };
}

function getTextRuntimeGenerationStatus(
  conversationId
) {
  const state =
    activeTextGenerations.get(
      conversationId
    );

  if (!state) {
    return {
      conversationId,
      active: false,
      status: "idle",
      generationId: null,
    };
  }

  return {
    conversationId,
    active: true,
    status:
      state.status,
    generationId:
      state.generationId,
    startedAt:
      state.startedAt,
    accumulatedCharacters:
      state.accumulatedText.length,
    modelId:
      state.modelId,
  };
}


// LUKE_AI_MULTI_MODEL_PARALLEL_GENERATION_V1
const multiModelPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "multi-model-policy.json"
);

const activeMultiModelGenerations =
  new Map();

function readMultiModelPolicy() {
  return readJsonFileStrict(
    multiModelPolicyPath,
    "Multi-model generation policy"
  );
}

function normalizeSelectedModelIds(
  modelIds
) {
  const policy =
    readMultiModelPolicy();

  const maximumModels =
    Number(
      policy.selection
        ?.maximumModels
    ) || 3;

  const normalized = [
    ...new Set(
      (
        Array.isArray(modelIds)
          ? modelIds
          : []
      )
        .map(
          (modelId) =>
            String(modelId || "")
              .trim()
        )
        .filter(Boolean)
    ),
  ];

  if (!normalized.length) {
    const error = new Error(
      "Select at least one text model."
    );

    error.statusCode = 400;
    throw error;
  }

  if (
    normalized.length >
    maximumModels
  ) {
    const error = new Error(
      `Select no more than ${maximumModels} models.`
    );

    error.statusCode = 400;
    throw error;
  }

  return normalized;
}

function tokenizeForSimilarity(
  value
) {
  return new Set(
    String(value || "")
      .toLowerCase()
      .replace(
        /[^\p{L}\p{N}\s]/gu,
        " "
      )
      .split(/\s+/)
      .map(
        (token) =>
          token.trim()
      )
      .filter(
        (token) =>
          token.length > 1
      )
  );
}

function calculateJaccardSimilarity(
  left,
  right
) {
  const leftTokens =
    tokenizeForSimilarity(left);

  const rightTokens =
    tokenizeForSimilarity(right);

  if (
    !leftTokens.size &&
    !rightTokens.size
  ) {
    return 1;
  }

  const intersection =
    [...leftTokens]
      .filter(
        (token) =>
          rightTokens.has(token)
      )
      .length;

  const union =
    new Set([
      ...leftTokens,
      ...rightTokens,
    ]).size;

  return union > 0
    ? intersection / union
    : 0;
}

function calculateResponseMetrics(
  response,
  prompt,
  allResponses
) {
  const content =
    String(response.content || "")
      .trim();

  const promptTokens =
    tokenizeForSimilarity(prompt);

  const responseTokens =
    tokenizeForSimilarity(content);

  const overlappingPromptTokens =
    [...promptTokens]
      .filter(
        (token) =>
          responseTokens.has(token)
      )
      .length;

  const relevance =
    promptTokens.size > 0
      ? Math.min(
          1,
          overlappingPromptTokens /
          Math.max(
            1,
            promptTokens.size
          )
        )
      : 0.5;

  const characterCount =
    content.length;

  const sentenceCount =
    content
      .split(/[.!?。！？\n]+/)
      .map(
        (value) =>
          value.trim()
      )
      .filter(Boolean)
      .length;

  const completeness =
    Math.min(
      1,
      characterCount / 700
    );

  const clarity =
    sentenceCount > 0
      ? Math.min(
          1,
          1 -
          Math.abs(
            characterCount /
            sentenceCount -
            110
          ) /
          300
        )
      : 0;

  const detail =
    Math.min(
      1,
      responseTokens.size / 120
    );

  const similarities =
    allResponses
      .filter(
        (candidate) =>
          candidate.modelId !==
          response.modelId
      )
      .map(
        (candidate) =>
          calculateJaccardSimilarity(
            content,
            candidate.content
          )
      );

  const maximumSimilarity =
    similarities.length
      ? Math.max(
          ...similarities
        )
      : 0;

  const uniqueness =
    Math.max(
      0,
      1 - maximumSimilarity
    );

  return {
    relevance:
      Number(
        relevance.toFixed(4)
      ),
    completeness:
      Number(
        completeness.toFixed(4)
      ),
    clarity:
      Number(
        Math.max(
          0,
          clarity
        ).toFixed(4)
      ),
    detail:
      Number(
        detail.toFixed(4)
      ),
    uniqueness:
      Number(
        uniqueness.toFixed(4)
      ),
    characterCount,
    sentenceCount,
    maximumSimilarity:
      Number(
        maximumSimilarity.toFixed(4)
      ),
  };
}

function evaluateMultiModelResponses(
  responses,
  prompt
) {
  const policy =
    readMultiModelPolicy();

  const weights =
    policy.evaluation
      ?.weights || {};

  const evaluated =
    responses.map(
      (response) => {
        const metrics =
          calculateResponseMetrics(
            response,
            prompt,
            responses
          );

        const score =
          metrics.relevance *
            Number(
              weights.relevance ??
              0.35
            ) +
          metrics.completeness *
            Number(
              weights.completeness ??
              0.3
            ) +
          metrics.clarity *
            Number(
              weights.clarity ??
              0.2
            ) +
          metrics.detail *
            Number(
              weights.detail ??
              0.1
            ) +
          metrics.uniqueness *
            Number(
              weights.uniqueness ??
              0.05
            );

        return {
          ...response,
          metrics,
          score:
            Number(
              score.toFixed(4)
            ),
        };
      }
    )
      .sort(
        (left, right) =>
          right.score -
          left.score
      )
      .map(
        (response, index) => ({
          ...response,
          rank:
            index + 1,
          best:
            index === 0,
        })
      );

  return {
    winner:
      evaluated[0] || null,
    responses:
      evaluated,
  };
}

function getInstalledTextModelsForSelection() {
  try {
    const registry =
      readInstalledTextModels();

    return (
      registry.models || []
    )
      .filter(
        (model) =>
          model.installedPath
      )
      .map(
        (model) => ({
          modelId:
            model.modelId,
          modelName:
            model.modelName ||
            model.modelId,
          version:
            model.version,
          variantId:
            model.variantId,
          quantization:
            model.quantization,
          runtime:
            model.runtime,
          installedPath:
            model.installedPath,
          active:
            registry.activeModelId ===
            model.modelId,
        })
      );
  } catch {
    return [];
  }
}

async function requestSingleModelGeneration(
  conversation,
  modelId,
  prompt,
  controller,
  onDelta,
  options = {}
) {
  const policy =
    readTextGenerationPolicy();

  const generationPath =
    policy.runtime
      ?.generationPath ||
    "/v1/chat/completions";

  const payload =
    createTextGenerationPayload(
      conversation,
      {
        modelId,
        response_format:
          options.response_format,
        responseFormat:
          options.responseFormat,
      }
    );

  const runtimeResponse =
    await fetch(
      buildTextRuntimeUrl(
        generationPath
      ),
      {
        method: "POST",
        headers: {
          "content-type":
            "application/json",
          accept:
            "text/event-stream, application/json",
          "x-luke-model-id":
            modelId,
        },
        body:
          JSON.stringify(payload),
        signal:
          controller.signal,
      }
    );

  if (!runtimeResponse.ok) {
    const errorText =
      await runtimeResponse.text();

    throw new Error(
      errorText ||
      `Model ${modelId} returned HTTP ${runtimeResponse.status}`
    );
  }

  if (!runtimeResponse.body) {
    throw new Error(
      `Model ${modelId} returned no response body.`
    );
  }

  const contentType =
    String(
      runtimeResponse.headers.get(
        "content-type"
      ) || ""
    ).toLowerCase();

  let accumulatedText = "";

  if (
    contentType.includes(
      "application/json"
    )
  ) {
    const body =
      await runtimeResponse.json();

    const delta =
      extractTextGenerationDelta(
        body
      );

    if (delta) {
      accumulatedText += delta;

      onDelta(delta);
    }
  } else {
    const reader =
      runtimeResponse.body
        .getReader();

    const decoder =
      new TextDecoder();

    let buffer = "";

    while (true) {
      const result =
        await reader.read();

      if (result.done) {
        break;
      }

      buffer += decoder.decode(
        result.value,
        {
          stream: true,
        }
      );

      const lines =
        buffer.split(/\r?\n/);

      buffer =
        lines.pop() || "";

      for (const rawLine of lines) {
        let line =
          rawLine.trim();

        if (
          !line ||
          line.startsWith(":")
        ) {
          continue;
        }

        if (
          line.startsWith("data:")
        ) {
          line =
            line
              .slice(5)
              .trim();
        }

        if (
          line === "[DONE]"
        ) {
          continue;
        }

        let eventPayload = null;

        try {
          eventPayload =
            JSON.parse(line);
        } catch {
          eventPayload = line;
        }

        const delta =
          extractTextGenerationDelta(
            eventPayload
          );

        if (!delta) {
          continue;
        }

        accumulatedText += delta;

        onDelta(delta);
      }
    }
  }

  return {
    modelId,
    content:
      accumulatedText.trim(),
    status:
      "completed",
    error:
      null,
  };
}

async function streamMultiModelGeneration(
  conversationId,
  modelIds,
  response,
  options = {}
) {
  const selectedModelIds =
    normalizeSelectedModelIds(
      modelIds
    );

  if (
    activeMultiModelGenerations
      .has(conversationId)
  ) {
    const error = new Error(
      "Multi-model generation is already running for this conversation."
    );

    error.statusCode = 409;
    throw error;
  }

  const store =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  const lastUserMessage =
    [...(
      conversation.messages || []
    )]
      .reverse()
      .find(
        (message) =>
          message.role === "user"
      );

  const prompt =
    lastUserMessage?.content || "";

  const generationId =
    createTextChatId(
      "multi-generation"
    );

  const controllers =
    new Map();

  const state = {
    generationId,
    conversationId,
    modelIds:
      selectedModelIds,
    status:
      "running",
    startedAt:
      new Date().toISOString(),
    stopped:
      false,
    controllers,
  };

  activeMultiModelGenerations.set(
    conversationId,
    state
  );

  response.writeHead(
    200,
    {
      "content-type":
        "text/event-stream; charset=utf-8",
      "cache-control":
        "no-cache, no-transform",
      connection:
        "keep-alive",
      "x-accel-buffering":
        "no",
    }
  );

  response.flushHeaders?.();

  writeTextGenerationEvent(
    response,
    "multi-start",
    {
      generationId,
      conversationId,
      modelIds:
        selectedModelIds,
      modelCount:
        selectedModelIds.length,
    }
  );

  try {
    const tasks =
      selectedModelIds.map(
        async (modelId) => {
          const controller =
            new AbortController();

          controllers.set(
            modelId,
            controller
          );

          try {
            const result =
              await requestSingleModelGeneration(
                conversation,
                modelId,
                prompt,
                controller,
                (delta) => {
                  writeTextGenerationEvent(
                    response,
                    "model-delta",
                    {
                      generationId,
                      modelId,
                      content:
                        delta,
                    }
                  );
                },
                {
                  response_format:
                    options.response_format,
                  responseFormat:
                    options.responseFormat,
                }
              );

            writeTextGenerationEvent(
              response,
              "model-complete",
              {
                generationId,
                modelId,
                content:
                  result.content,
              }
            );

            return result;
          } catch (error) {
            const stopped =
              state.stopped ||
              error?.name ===
                "AbortError";

            const result = {
              modelId,
              content: "",
              status:
                stopped
                  ? "stopped"
                  : "failed",
              error:
                stopped
                  ? null
                  : (
                      error instanceof Error
                        ? error.message
                        : String(error)
                    ),
            };

            writeTextGenerationEvent(
              response,
              stopped
                ? "model-stopped"
                : "model-error",
              {
                generationId,
                ...result,
              }
            );

            return result;
          }
        }
      );

    const rawResults =
      await Promise.all(tasks);

    const completedResponses =
      rawResults.filter(
        (result) =>
          result.status ===
            "completed" &&
          result.content.trim()
      );

    const baseEvaluation =
      evaluateMultiModelResponses(
        completedResponses,
        prompt
      );

    const adaptiveResponses =
      applyAdaptiveFeedbackScores(
        baseEvaluation.responses
      );

    const evaluation = {
      winner:
        adaptiveResponses[0] || null,
      responses:
        adaptiveResponses,
    };

    const savedMessages = [];

    for (
      const evaluated
      of evaluation.responses
    ) {
      const saved =
        appendTextChatMessage(
          conversationId,
          {
            role:
              "assistant",
            content:
              evaluated.content,
            modelId:
              evaluated.modelId,
            metadata: {
              source:
                "multi-model-generation",
              generationId,
              multiModel: true,
              score:
                evaluated.score,
              rank:
                evaluated.rank,
              best:
                evaluated.best,
              metrics:
                evaluated.metrics,
              autosaved:
                true,
            },
          }
        );

      if (saved?.message) {
        savedMessages.push(
          saved.message
        );
      }
    }

    state.status =
      state.stopped
        ? "stopped"
        : "completed";

    state.completedAt =
      new Date().toISOString();

    writeTextGenerationEvent(
      response,
      "multi-complete",
      {
        generationId,
        conversationId,
        stopped:
          state.stopped,
        winnerModelId:
          evaluation.winner
            ?.modelId ||
          null,
        winnerScore:
          evaluation.winner
            ?.score ||
          null,
        responses:
          evaluation.responses,
        savedMessages,
      }
    );
  } finally {
    activeMultiModelGenerations
      .delete(conversationId);

    if (!response.writableEnded) {
      response.end();
    }
  }
}

function stopMultiModelGeneration(
  conversationId
) {
  const state =
    activeMultiModelGenerations
      .get(conversationId);

  if (!state) {
    return {
      stopped: false,
      reason:
        "No active multi-model generation.",
    };
  }

  state.stopped = true;
  state.status =
    "stopping";

  for (
    const controller
    of state.controllers.values()
  ) {
    controller.abort();
  }

  return {
    stopped: true,
    generationId:
      state.generationId,
    modelIds:
      state.modelIds,
  };
}


// LUKE_AI_JUDGE_SYNTHESIS_V1
const aiJudgePolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "judge-synthesis-policy.json"
);

const activeJudgeSyntheses =
  new Map();

function readAiJudgePolicy() {
  return readJsonFileStrict(
    aiJudgePolicyPath,
    "AI Judge synthesis policy"
  );
}

function getLatestMultiModelResponses(
  conversation
) {
  const messages =
    conversation.messages || [];

  const candidates =
    messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          message.metadata?.multiModel === true
      )
      .slice(-3)
      .map(
        (message) => ({
          messageId: message.id,
          modelId:
            message.modelId ||
            "unknown-model",
          content:
            message.content,
          score:
            Number(
              message.metadata?.score
            ) || 0,
          rank:
            Number(
              message.metadata?.rank
            ) || 999,
          best:
            message.metadata?.best === true,
          metrics:
            message.metadata?.metrics || {},
        })
      )
      .sort(
        (left, right) =>
          left.rank - right.rank
      );

  return candidates;
}

function buildAiJudgePrompt(
  conversation,
  responses
) {
  const lastUserMessage =
    [...(
      conversation.messages || []
    )]
      .reverse()
      .find(
        (message) =>
          message.role === "user"
      );

  const responseSections =
    responses.map(
      (response, index) => (
        `คำตอบที่ ${index + 1}\n` +
        `Model ID: ${response.modelId}\n` +
        `Rank: ${response.rank}\n` +
        `เนื้อหา:\n${response.content}`
      )
    );

  return [
    "คุณคือ AI Judge และ Final Answer Synthesizer",
    "หน้าที่คือรวมคำตอบจากหลายโมเดลให้เป็นคำตอบสุดท้ายเพียงคำตอบเดียว",
    "",
    "ข้อกำหนด:",
    "- ตอบด้วยภาษาเดียวกับผู้ใช้",
    "- รักษาข้อมูลที่ถูกต้องและมีประโยชน์",
    "- รวมจุดแข็งของแต่ละคำตอบ",
    "- ลบข้อความซ้ำ",
    "- แก้ความขัดแย้งโดยเลือกข้อมูลที่สมเหตุสมผลและสอดคล้องที่สุด",
    "- ไม่กล่าวถึงคะแนน อันดับ หรือขั้นตอนประเมินภายใน",
    "- ไม่กล่าวว่าเป็นการรวมจากหลายโมเดล",
    "- ไม่ถามข้อมูลเดิมที่มีอยู่แล้วซ้ำ",
    "",
    `คำถามของผู้ใช้:\n${lastUserMessage?.content || ""}`,
    "",
    ...responseSections,
    "",
    "สร้าง Final Answer ที่สมบูรณ์ ชัดเจน และพร้อมส่งให้ผู้ใช้:",
  ].join("\n\n");
}

function selectJudgeModelId(
  conversation,
  responses,
  requestedJudgeModelId
) {
  if (
    typeof requestedJudgeModelId ===
      "string" &&
    requestedJudgeModelId.trim()
  ) {
    return requestedJudgeModelId.trim();
  }

  const policy =
    readAiJudgePolicy();

  if (
    policy.judge
      ?.preferBestResponseModel !== false
  ) {
    const best =
      responses.find(
        (response) =>
          response.best === true
      ) ||
      responses[0];

    if (best?.modelId) {
      return best.modelId;
    }
  }

  return getTextGenerationModelId(
    conversation
  );
}

function saveAiJudgeFinalAnswer(
  conversationId,
  content,
  {
    judgeModelId,
    sourceResponses,
    synthesisId,
    fallback = false,
  }
) {
  const normalized =
    String(content || "").trim();

  if (!normalized) {
    return null;
  }

  const saved =
    appendTextChatMessage(
      conversationId,
      {
        role: "assistant",
        content: normalized,
        modelId:
          judgeModelId || null,
        metadata: {
          source:
            fallback
              ? "ai-judge-fallback"
              : "ai-judge-synthesis",
          synthesisId,
          finalAnswer: true,
          best: true,
          fallback,
          judgeModelId:
            judgeModelId || null,
          sourceModelIds:
            sourceResponses.map(
              (response) =>
                response.modelId
            ),
          sourceMessageIds:
            sourceResponses.map(
              (response) =>
                response.messageId
            ),
          autosaved: true,
        },
      }
    );

  return saved?.message || null;
}

async function streamAiJudgeSynthesis(
  conversationId,
  response,
  {
    judgeModelId = null,
    response_format = null,
    responseFormat = null,
  } = {}
) {
  if (
    activeJudgeSyntheses.has(
      conversationId
    )
  ) {
    const error = new Error(
      "AI Judge synthesis is already running for this conversation."
    );

    error.statusCode = 409;
    throw error;
  }

  const store =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  const sourceResponses =
    getLatestMultiModelResponses(
      conversation
    );

  if (!sourceResponses.length) {
    const error = new Error(
      "No multi-model responses are available for synthesis."
    );

    error.statusCode = 409;
    throw error;
  }

  const selectedJudgeModelId =
    selectJudgeModelId(
      conversation,
      sourceResponses,
      judgeModelId
    );

  const policy =
    readAiJudgePolicy();

  const generationPolicy =
    readTextGenerationPolicy();
  const normalizedResponseFormat =
    normalizeLlmResponseFormatCandidate(
      response_format,
      responseFormat
    );

  const synthesisId =
    createTextChatId(
      "judge-synthesis"
    );

  const controller =
    new AbortController();

  const state = {
    synthesisId,
    conversationId,
    judgeModelId:
      selectedJudgeModelId,
    controller,
    status: "starting",
    accumulatedText: "",
    startedAt:
      new Date().toISOString(),
    completedAt: null,
    fallback: false,
    error: null,
  };

  activeJudgeSyntheses.set(
    conversationId,
    state
  );

  response.writeHead(
    200,
    {
      "content-type":
        "text/event-stream; charset=utf-8",
      "cache-control":
        "no-cache, no-transform",
      connection:
        "keep-alive",
      "x-accel-buffering":
        "no",
    }
  );

  response.flushHeaders?.();

  writeTextGenerationEvent(
    response,
    "judge-start",
    {
      synthesisId,
      conversationId,
      judgeModelId:
        selectedJudgeModelId,
      sourceModelIds:
        sourceResponses.map(
          (item) =>
            item.modelId
        ),
    }
  );

  try {
    state.status = "streaming";

    const runtimeResponse =
      await fetch(
        buildTextRuntimeUrl(
          generationPolicy.runtime
            ?.generationPath ||
          "/v1/chat/completions"
        ),
        {
          method: "POST",
          headers: {
            "content-type":
              "application/json",
            accept:
              "text/event-stream, application/json",
            "x-luke-model-id":
              selectedJudgeModelId,
            "x-luke-generation-mode":
              "judge-synthesis",
          },
          body: JSON.stringify({
            model:
              selectedJudgeModelId,
            messages: [
              {
                role: "system",
                content:
                  "You are an expert AI judge and response synthesizer.",
              },
              {
                role: "user",
                content:
                  buildAiJudgePrompt(
                    conversation,
                    sourceResponses
                  ),
              },
            ],
            stream: true,
            temperature:
              Number(
                policy.judge
                  ?.temperature
              ) || 0.3,
            top_p:
              Number(
                policy.judge
                  ?.topP
              ) || 0.85,
            max_tokens:
              Number(
                policy.judge
                  ?.maxTokens
              ) || 3072,
            ...(normalizedResponseFormat
              ? {
                  response_format:
                    normalizedResponseFormat,
                }
              : {}),
          }),
          signal:
            controller.signal,
        }
      );

    if (!runtimeResponse.ok) {
      throw new Error(
        await runtimeResponse.text() ||
        `Judge runtime HTTP ${runtimeResponse.status}`
      );
    }

    if (!runtimeResponse.body) {
      throw new Error(
        "Judge runtime returned no response body."
      );
    }

    const contentType =
      String(
        runtimeResponse.headers.get(
          "content-type"
        ) || ""
      ).toLowerCase();

    if (
      contentType.includes(
        "application/json"
      )
    ) {
      const payload =
        await runtimeResponse.json();

      const delta =
        extractTextGenerationDelta(
          payload
        );

      if (delta) {
        state.accumulatedText +=
          delta;

        writeTextGenerationEvent(
          response,
          "judge-delta",
          {
            synthesisId,
            content: delta,
          }
        );
      }
    } else {
      const reader =
        runtimeResponse.body
          .getReader();

      const decoder =
        new TextDecoder();

      let buffer = "";

      while (true) {
        const result =
          await reader.read();

        if (result.done) {
          break;
        }

        buffer += decoder.decode(
          result.value,
          {
            stream: true,
          }
        );

        const lines =
          buffer.split(/\r?\n/);

        buffer =
          lines.pop() || "";

        for (const rawLine of lines) {
          let line =
            rawLine.trim();

          if (
            !line ||
            line.startsWith(":")
          ) {
            continue;
          }

          if (
            line.startsWith("data:")
          ) {
            line =
              line
                .slice(5)
                .trim();
          }

          if (
            line === "[DONE]"
          ) {
            continue;
          }

          let payload = null;

          try {
            payload =
              JSON.parse(line);
          } catch {
            payload = line;
          }

          const delta =
            extractTextGenerationDelta(
              payload
            );

          if (!delta) {
            continue;
          }

          state.accumulatedText +=
            delta;

          writeTextGenerationEvent(
            response,
            "judge-delta",
            {
              synthesisId,
              content: delta,
            }
          );
        }
      }
    }

    if (!state.accumulatedText.trim()) {
      throw new Error(
        "AI Judge returned an empty response."
      );
    }

    const savedMessage =
      saveAiJudgeFinalAnswer(
        conversationId,
        state.accumulatedText,
        {
          judgeModelId:
            selectedJudgeModelId,
          sourceResponses,
          synthesisId,
          fallback: false,
        }
      );

    state.status = "completed";

    state.completedAt =
      new Date().toISOString();

    writeTextGenerationEvent(
      response,
      "judge-complete",
      {
        synthesisId,
        conversationId,
        judgeModelId:
          selectedJudgeModelId,
        content:
          state.accumulatedText,
        message:
          savedMessage,
        fallback: false,
        autosaved:
          Boolean(savedMessage),
      }
    );
  } catch (error) {
    const fallbackEnabled =
      policy.fallback?.enabled !==
        false;

    const fallbackResponse =
      sourceResponses.find(
        (item) =>
          item.best === true
      ) ||
      sourceResponses[0];

    if (
      fallbackEnabled &&
      fallbackResponse?.content
    ) {
      state.fallback = true;

      state.status =
        "completed-with-fallback";

      state.accumulatedText =
        fallbackResponse.content;

      state.completedAt =
        new Date().toISOString();

      const savedMessage =
        saveAiJudgeFinalAnswer(
          conversationId,
          fallbackResponse.content,
          {
            judgeModelId:
              fallbackResponse.modelId,
            sourceResponses,
            synthesisId,
            fallback: true,
          }
        );

      writeTextGenerationEvent(
        response,
        "judge-fallback",
        {
          synthesisId,
          conversationId,
          judgeModelId:
            fallbackResponse.modelId,
          content:
            fallbackResponse.content,
          message:
            savedMessage,
          fallback: true,
          autosaved:
            Boolean(savedMessage),
          reason:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    } else {
      state.status = "failed";

      state.error =
        error instanceof Error
          ? error.message
          : String(error);

      state.completedAt =
        new Date().toISOString();

      writeTextGenerationEvent(
        response,
        "error",
        {
          synthesisId,
          error:
            state.error,
        }
      );
    }
  } finally {
    activeJudgeSyntheses.delete(
      conversationId
    );

    if (!response.writableEnded) {
      response.end();
    }
  }
}

function stopAiJudgeSynthesis(
  conversationId
) {
  const state =
    activeJudgeSyntheses.get(
      conversationId
    );

  if (!state) {
    return {
      stopped: false,
      reason:
        "No active AI Judge synthesis.",
    };
  }

  state.status = "stopping";
  state.controller.abort();

  return {
    stopped: true,
    synthesisId:
      state.synthesisId,
  };
}


// LUKE_AI_TEXT_MODEL_FEEDBACK_V1
const textModelFeedbackPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "feedback-policy.json"
);

const textModelFeedbackStorePath = path.join(
  ROOT,
  "app",
  "runtime-state",
  "text-chat",
  "model-feedback.json"
);

function readTextModelFeedbackPolicy() {
  return readJsonFileStrict(
    textModelFeedbackPolicyPath,
    "Text model feedback policy"
  );
}

function createInitialTextModelFeedbackStore() {
  return {
    schemaVersion: 1,
    updatedAt: null,
    modelScores: {},
    messageFeedback: {},
    events: [],
  };
}

function readTextModelFeedbackStore() {
  if (!fs.existsSync(textModelFeedbackStorePath)) {
    const initial =
      createInitialTextModelFeedbackStore();

    writeJsonFileAtomic(
      textModelFeedbackStorePath,
      initial
    );

    return initial;
  }

  return readJsonFileStrict(
    textModelFeedbackStorePath,
    "Text model feedback store"
  );
}

function writeTextModelFeedbackStore(store) {
  store.updatedAt =
    new Date().toISOString();

  writeJsonFileAtomic(
    textModelFeedbackStorePath,
    store
  );
}

function findConversationMessage(
  conversation,
  messageId
) {
  return (
    conversation.messages?.find(
      (message) =>
        message.id === messageId
    ) || null
  );
}

function getFeedbackPoints(
  feedbackType
) {
  const policy =
    readTextModelFeedbackPolicy();

  if (feedbackType === "like") {
    return Number(
      policy.scoring?.likePoints
    ) || 1;
  }

  if (feedbackType === "dislike") {
    return Number(
      policy.scoring?.dislikePoints
    ) || -1;
  }

  if (feedbackType === "preferred") {
    return Number(
      policy.scoring?.preferredPoints
    ) || 3;
  }

  if (feedbackType === "regenerate") {
    return Number(
      policy.scoring?.regeneratePenalty
    ) || -0.25;
  }

  return 0;
}

function clampFeedbackScore(value) {
  const policy =
    readTextModelFeedbackPolicy();

  const minimum =
    Number(
      policy.scoring
        ?.minimumFeedbackScore
    );

  const maximum =
    Number(
      policy.scoring
        ?.maximumFeedbackScore
    );

  return Math.max(
    Number.isFinite(minimum)
      ? minimum
      : -10,
    Math.min(
      Number.isFinite(maximum)
        ? maximum
        : 10,
      value
    )
  );
}

function calculateModelFeedbackSummary(
  modelEntry
) {
  const likes =
    Number(modelEntry.likes) || 0;

  const dislikes =
    Number(modelEntry.dislikes) || 0;

  const preferred =
    Number(modelEntry.preferred) || 0;

  const regenerations =
    Number(modelEntry.regenerations) || 0;

  const total =
    likes +
    dislikes +
    preferred +
    regenerations;

  const rawScore =
    Number(modelEntry.rawScore) || 0;

  const normalizedScore =
    total > 0
      ? Math.max(
          -1,
          Math.min(
            1,
            rawScore /
            Math.max(1, total * 3)
          )
        )
      : 0;

  return {
    ...modelEntry,
    total,
    normalizedScore:
      Number(
        normalizedScore.toFixed(4)
      ),
  };
}

function recordTextModelFeedback({
  conversationId,
  messageId,
  feedbackType,
}) {
  const allowed =
    new Set([
      "like",
      "dislike",
      "preferred",
      "regenerate",
      "clear",
    ]);

  if (!allowed.has(feedbackType)) {
    const error = new Error(
      "Invalid feedback type."
    );

    error.statusCode = 400;
    throw error;
  }

  const chatStore =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      chatStore,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  const message =
    findConversationMessage(
      conversation,
      messageId
    );

  if (
    !message ||
    message.role !== "assistant"
  ) {
    const error = new Error(
      "Assistant message was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  const modelId =
    message.modelId ||
    message.metadata?.judgeModelId ||
    "unknown-model";

  const feedbackStore =
    readTextModelFeedbackStore();

  const previous =
    feedbackStore.messageFeedback[
      messageId
    ] || null;

  const modelEntry =
    feedbackStore.modelScores[
      modelId
    ] || {
      modelId,
      likes: 0,
      dislikes: 0,
      preferred: 0,
      regenerations: 0,
      rawScore: 0,
    };

  if (
    previous &&
    previous.feedbackType !== "clear"
  ) {
    const previousPoints =
      getFeedbackPoints(
        previous.feedbackType
      );

    modelEntry.rawScore =
      Number(modelEntry.rawScore) -
      previousPoints;

    if (previous.feedbackType === "like") {
      modelEntry.likes =
        Math.max(
          0,
          Number(modelEntry.likes) - 1
        );
    }

    if (previous.feedbackType === "dislike") {
      modelEntry.dislikes =
        Math.max(
          0,
          Number(modelEntry.dislikes) - 1
        );
    }

    if (previous.feedbackType === "preferred") {
      modelEntry.preferred =
        Math.max(
          0,
          Number(modelEntry.preferred) - 1
        );
    }

    if (previous.feedbackType === "regenerate") {
      modelEntry.regenerations =
        Math.max(
          0,
          Number(modelEntry.regenerations) - 1
        );
    }
  }

  if (feedbackType !== "clear") {
    const points =
      getFeedbackPoints(
        feedbackType
      );

    modelEntry.rawScore =
      clampFeedbackScore(
        Number(modelEntry.rawScore) +
        points
      );

    if (feedbackType === "like") {
      modelEntry.likes =
        Number(modelEntry.likes) + 1;
    }

    if (feedbackType === "dislike") {
      modelEntry.dislikes =
        Number(modelEntry.dislikes) + 1;
    }

    if (feedbackType === "preferred") {
      modelEntry.preferred =
        Number(modelEntry.preferred) + 1;
    }

    if (feedbackType === "regenerate") {
      modelEntry.regenerations =
        Number(modelEntry.regenerations) + 1;
    }
  }

  const now =
    new Date().toISOString();

  feedbackStore.modelScores[
    modelId
  ] = calculateModelFeedbackSummary(
    modelEntry
  );

  feedbackStore.messageFeedback[
    messageId
  ] = {
    conversationId,
    messageId,
    modelId,
    feedbackType,
    updatedAt: now,
  };

  feedbackStore.events.push({
    id:
      createTextChatId(
        "feedback"
      ),
    conversationId,
    messageId,
    modelId,
    feedbackType,
    previousFeedbackType:
      previous?.feedbackType || null,
    createdAt: now,
  });

  const policy =
    readTextModelFeedbackPolicy();

  const maximumEvents =
    Number(
      policy.history
        ?.maximumEvents
    ) || 10000;

  feedbackStore.events =
    feedbackStore.events.slice(
      -maximumEvents
    );

  message.metadata = {
    ...(message.metadata || {}),
    userFeedback:
      feedbackType,
    feedbackUpdatedAt:
      now,
  };

  if (feedbackType === "preferred") {
    for (
      const candidate
      of conversation.messages || []
    ) {
      if (
        candidate.role === "assistant"
      ) {
        candidate.metadata = {
          ...(candidate.metadata || {}),
          userPreferred:
            candidate.id === messageId,
        };
      }
    }
  }

  conversation.updatedAt = now;

  writeTextChatStore(chatStore);
  writeTextModelFeedbackStore(
    feedbackStore
  );

  return {
    message,
    feedback:
      feedbackStore.messageFeedback[
        messageId
      ],
    modelScore:
      feedbackStore.modelScores[
        modelId
      ],
  };
}

function getAdaptiveModelScore(
  modelId
) {
  const store =
    readTextModelFeedbackStore();

  return (
    store.modelScores?.[
      modelId
    ]?.normalizedScore || 0
  );
}

function applyAdaptiveFeedbackScores(
  responses
) {
  const policy =
    readTextModelFeedbackPolicy();

  const baseWeight =
    Number(
      policy.scoring?.baseWeight
    ) || 0.85;

  const feedbackWeight =
    Number(
      policy.scoring
        ?.feedbackWeight
    ) || 0.15;

  return responses
    .map(
      (response) => {
        const feedbackScore =
          getAdaptiveModelScore(
            response.modelId
          );

        const adjustedScore =
          response.score *
            baseWeight +
          (
            (feedbackScore + 1) /
            2
          ) *
            feedbackWeight;

        return {
          ...response,
          originalScore:
            response.score,
          feedbackScore,
          score:
            Number(
              adjustedScore.toFixed(4)
            ),
        };
      }
    )
    .sort(
      (left, right) =>
        right.score -
        left.score
    )
    .map(
      (response, index) => ({
        ...response,
        rank: index + 1,
        best: index === 0,
      })
    );
}

function getTextModelFeedbackSummary() {
  const store =
    readTextModelFeedbackStore();

  return {
    updatedAt:
      store.updatedAt,
    modelScores:
      Object.values(
        store.modelScores || {}
      )
        .map(
          calculateModelFeedbackSummary
        )
        .sort(
          (left, right) =>
            right.normalizedScore -
            left.normalizedScore
        ),
    feedbackCount:
      Object.keys(
        store.messageFeedback || {}
      ).length,
    eventCount:
      store.events?.length || 0,
  };
}


// LUKE_AI_AUTOMATIC_MODEL_ROUTER_V1
const automaticModelRouterPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "model-router-policy.json"
);

function readAutomaticModelRouterPolicy() {
  return readJsonFileStrict(
    automaticModelRouterPolicyPath,
    "Automatic model router policy"
  );
}

function normalizeRouterText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function detectModelRouterTaskType(prompt) {
  const policy =
    readAutomaticModelRouterPolicy();

  const normalizedPrompt =
    normalizeRouterText(prompt);

  let selectedType = "general";
  let selectedScore = 0;
  const matches = {};

  for (
    const [
      taskType,
      taskConfig,
    ]
    of Object.entries(
      policy.taskTypes || {}
    )
  ) {
    const keywords =
      Array.isArray(taskConfig.keywords)
        ? taskConfig.keywords
        : [];

    let score = 0;
    const matchedKeywords = [];

    for (const keyword of keywords) {
      const normalizedKeyword =
        normalizeRouterText(keyword);

      if (
        normalizedKeyword &&
        normalizedPrompt.includes(
          normalizedKeyword
        )
      ) {
        score +=
          normalizedKeyword.length > 8
            ? 2
            : 1;

        matchedKeywords.push(keyword);
      }
    }

    matches[taskType] = {
      score,
      matchedKeywords,
    };

    if (score > selectedScore) {
      selectedType = taskType;
      selectedScore = score;
    }
  }

  const thaiCharacterCount =
    (
      String(prompt || "")
        .match(/[\u0E00-\u0E7F]/g)
      || []
    ).length;

  const totalCharacters =
    Math.max(
      1,
      String(prompt || "").length
    );

  const thaiRatio =
    thaiCharacterCount /
    totalCharacters;

  if (
    thaiRatio >= 0.35 &&
    selectedScore === 0
  ) {
    selectedType = "thai";
  }

  return {
    taskType: selectedType,
    confidence:
      selectedScore > 0
        ? Math.min(
            1,
            0.45 +
            selectedScore * 0.12
          )
        : 0.35,
    thaiRatio:
      Number(thaiRatio.toFixed(4)),
    matches,
  };
}

function getRouterInstalledModels() {
  try {
    const registry =
      readInstalledTextModels();

    return (
      registry.models || []
    )
      .filter(
        (model) =>
          model.installedPath
      )
      .map(
        (model) => ({
          modelId:
            model.modelId,
          modelName:
            model.modelName ||
            model.modelId,
          version:
            model.version || null,
          variantId:
            model.variantId || null,
          quantization:
            model.quantization || null,
          runtime:
            model.runtime || null,
          installedPath:
            model.installedPath,
          contextLength:
            Number(
              model.contextLength
            ) || null,
          capabilities:
            Array.isArray(
              model.capabilities
            )
              ? model.capabilities
              : [],
          active:
            registry.activeModelId ===
            model.modelId,
        })
      );
  } catch {
    return [];
  }
}

function getRouterCapabilityText(model) {
  return normalizeRouterText([
    model.modelId,
    model.modelName,
    model.variantId,
    model.quantization,
    model.runtime,
    ...(model.capabilities || []),
  ].join(" "));
}

function calculateRouterTaskCapability(
  model,
  taskType
) {
  const policy =
    readAutomaticModelRouterPolicy();

  const hints =
    policy.capabilityHints?.[
      taskType
    ] ||
    policy.capabilityHints?.general ||
    [];

  const capabilityText =
    getRouterCapabilityText(model);

  if (!hints.length) {
    return 0.5;
  }

  const matched =
    hints.filter(
      (hint) =>
        capabilityText.includes(
          normalizeRouterText(hint)
        )
    );

  return Math.min(
    1,
    0.3 +
    matched.length /
      Math.max(1, hints.length) *
      0.7
  );
}

function getRouterFeedbackScore(
  modelId
) {
  try {
    return Math.max(
      0,
      Math.min(
        1,
        (
          getAdaptiveModelScore(
            modelId
          ) +
          1
        ) / 2
      )
    );
  } catch {
    return 0.5;
  }
}

function getRouterHardwareScore(
  modelId
) {
  try {
    const hardware =
      getTextModelHardwareRecommendation(
        modelId
      );

    if (!hardware) {
      return 0.5;
    }

    const selected =
      hardware.variants?.find(
        (variant) =>
          variant.id ===
          hardware.recommendedVariantId
      );

    if (!selected) {
      return hardware.compatible
        ? 0.65
        : 0;
    }

    if (
      selected.compatibility ===
      "recommended"
    ) {
      return 1;
    }

    if (
      selected.compatibility ===
      "compatible"
    ) {
      return 0.72;
    }

    return 0;
  } catch {
    return 0.5;
  }
}

function getRouterContextScore(
  model,
  estimatedPromptTokens
) {
  const contextLength =
    Number(model.contextLength) ||
    32768;

  if (
    estimatedPromptTokens >
    contextLength
  ) {
    return 0;
  }

  const usage =
    estimatedPromptTokens /
    contextLength;

  if (usage <= 0.25) {
    return 1;
  }

  if (usage <= 0.5) {
    return 0.85;
  }

  if (usage <= 0.75) {
    return 0.65;
  }

  return 0.4;
}

function getRouterLanguageScore(
  model,
  taskDetection
) {
  const capabilityText =
    getRouterCapabilityText(model);

  if (
    taskDetection.thaiRatio <
    0.2
  ) {
    return 0.7;
  }

  if (
    capabilityText.includes("thai") ||
    capabilityText.includes(
      "multilingual"
    ) ||
    capabilityText.includes("qwen") ||
    capabilityText.includes("llama")
  ) {
    return 1;
  }

  return 0.55;
}

function routeTextModel({
  prompt,
  conversationId = null,
  excludedModelIds = [],
} = {}) {
  const normalizedPrompt =
    String(prompt || "").trim();

  if (!normalizedPrompt) {
    const error = new Error(
      "Prompt is required for model routing."
    );

    error.statusCode = 400;
    throw error;
  }

  const policy =
    readAutomaticModelRouterPolicy();

  const taskDetection =
    detectModelRouterTaskType(
      normalizedPrompt
    );

  const installedModels =
    getRouterInstalledModels();

  if (!installedModels.length) {
    const error = new Error(
      "No installed text models are available."
    );

    error.statusCode = 409;
    throw error;
  }

  const excluded =
    new Set(
      (
        Array.isArray(excludedModelIds)
          ? excludedModelIds
          : []
      )
        .map(
          (modelId) =>
            String(modelId || "")
              .trim()
        )
        .filter(Boolean)
    );

  const estimatedPromptTokens =
    estimateTextChatTokens(
      normalizedPrompt
    );

  const weights =
    policy.weights || {};

  const scoredModels =
    installedModels
      .filter(
        (model) =>
          !excluded.has(
            model.modelId
          )
      )
      .filter(
        (model) => {
          const health =
            isModelCircuitAvailable(
              model.modelId
            );

          return (
            health.available === true
          );
        }
      )
      .map(
        (model) => {
          const components = {
            taskCapability:
              calculateRouterTaskCapability(
                model,
                taskDetection.taskType
              ),
            userFeedback:
              getRouterFeedbackScore(
                model.modelId
              ),
            hardwareCompatibility:
              getRouterHardwareScore(
                model.modelId
              ),
            contextFit:
              getRouterContextScore(
                model,
                estimatedPromptTokens
              ),
            languageFit:
              getRouterLanguageScore(
                model,
                taskDetection
              ),
            availability:
              model.installedPath
                ? 1
                : 0,
          };

          const score =
            components.taskCapability *
              Number(
                weights.taskCapability ??
                0.38
              ) +
            components.userFeedback *
              Number(
                weights.userFeedback ??
                0.22
              ) +
            components.hardwareCompatibility *
              Number(
                weights.hardwareCompatibility ??
                0.15
              ) +
            components.contextFit *
              Number(
                weights.contextFit ??
                0.1
              ) +
            components.languageFit *
              Number(
                weights.languageFit ??
                0.08
              ) +
            components.availability *
              Number(
                weights.availability ??
                0.07
              );

          return {
            ...model,
            routeScore:
              Number(
                score.toFixed(4)
              ),
            components: {
              taskCapability:
                Number(
                  components
                    .taskCapability
                    .toFixed(4)
                ),
              userFeedback:
                Number(
                  components
                    .userFeedback
                    .toFixed(4)
                ),
              hardwareCompatibility:
                Number(
                  components
                    .hardwareCompatibility
                    .toFixed(4)
                ),
              contextFit:
                Number(
                  components
                    .contextFit
                    .toFixed(4)
                ),
              languageFit:
                Number(
                  components
                    .languageFit
                    .toFixed(4)
                ),
              availability:
                components.availability,
            },
          };
        }
      )
      .filter(
        (model) =>
          model.routeScore >=
          Number(
            policy.routing
              ?.minimumScore ??
            0.1
          )
      )
      .sort(
        (left, right) =>
          right.routeScore -
          left.routeScore
      );

  const selectedModel =
    scoredModels[0] || null;

  if (!selectedModel) {
    const error = new Error(
      "No compatible model was found for this prompt."
    );

    error.statusCode = 409;
    throw error;
  }

  const maximumFallbackModels =
    Number(
      policy.routing
        ?.maximumFallbackModels
    ) || 2;

  const fallbackModels =
    scoredModels
      .slice(
        1,
        1 + maximumFallbackModels
      );

  const reasons = [];

  reasons.push(
    `เหมาะกับงานประเภท ${taskDetection.taskType}`
  );

  if (
    selectedModel.components
      .userFeedback >= 0.6
  ) {
    reasons.push(
      "มีคะแนนความพึงพอใจจากผู้ใช้ในระดับดี"
    );
  }

  if (
    selectedModel.components
      .hardwareCompatibility >=
    0.7
  ) {
    reasons.push(
      "เหมาะกับ Hardware ปัจจุบัน"
    );
  }

  if (
    selectedModel.components
      .languageFit >= 0.8
  ) {
    reasons.push(
      "รองรับภาษาของคำถามได้ดี"
    );
  }

  return {
    conversationId,
    prompt:
      normalizedPrompt,
    taskDetection,
    estimatedPromptTokens,
    selectedModel,
    fallbackModels,
    reasons,
    evaluatedModels:
      scoredModels,
    routedAt:
      new Date().toISOString(),
  };
}

function getConversationLatestUserPrompt(
  conversationId
) {
  const store =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    return null;
  }

  return (
    [...(
      conversation.messages || []
    )]
      .reverse()
      .find(
        (message) =>
          message.role === "user"
      )
      ?.content ||
    null
  );
}


// LUKE_AI_RUNTIME_FAILURE_RECOVERY_V1
const runtimeRecoveryPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "runtime-recovery-policy.json"
);

const activeRecoveryGenerations = new Map();

function readRuntimeRecoveryPolicy() {
  return readJsonFileStrict(
    runtimeRecoveryPolicyPath,
    "Runtime recovery policy"
  );
}

function delayRuntimeRecovery(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function classifyRuntimeRecoveryError(error) {
  const message =
    error instanceof Error
      ? error.message
      : String(error);

  if (
    error?.name === "AbortError" ||
    /timeout|timed out|aborted/i.test(message)
  ) {
    return "timeout";
  }

  if (
    /fetch failed|ECONNREFUSED|ECONNRESET|socket|network|connection/i.test(
      message
    )
  ) {
    return "connection";
  }

  if (
    /HTTP\s+[45]\d\d|runtime HTTP|returned HTTP/i.test(
      message
    )
  ) {
    return "http";
  }

  if (
    /empty response|no response body|returned no response/i.test(
      message
    )
  ) {
    return "empty-response";
  }

  return "runtime-error";
}

function shouldContinueRuntimeRecovery(
  errorType
) {
  const policy =
    readRuntimeRecoveryPolicy();

  if (errorType === "timeout") {
    return (
      policy.recovery
        ?.continueOnTimeout !== false
    );
  }

  if (errorType === "connection") {
    return (
      policy.recovery
        ?.continueOnConnectionError !== false
    );
  }

  if (errorType === "http") {
    return (
      policy.recovery
        ?.continueOnHttpError !== false
    );
  }

  if (errorType === "empty-response") {
    return (
      policy.recovery
        ?.continueOnEmptyResponse !== false
    );
  }

  return true;
}

function buildRuntimeRecoveryModelOrder({
  conversation,
  requestedModelId = null,
} = {}) {
  const policy =
    readRuntimeRecoveryPolicy();

  const latestPrompt =
    [...(
      conversation.messages || []
    )]
      .reverse()
      .find(
        (message) =>
          message.role === "user"
      )
      ?.content || "";

  let routing = null;

  try {
    routing =
      routeTextModel({
        prompt:
          latestPrompt,
        conversationId:
          conversation.id,
      });
  } catch {}

  const candidates = [];

  if (
    policy.routing
      ?.respectManualModelFirst !== false &&
    requestedModelId
  ) {
    candidates.push({
      modelId:
        requestedModelId,
      source:
        "manual",
      routeScore:
        null,
    });
  }

  if (
    routing?.selectedModel?.modelId
  ) {
    candidates.push({
      modelId:
        routing.selectedModel.modelId,
      source:
        "router-primary",
      routeScore:
        routing.selectedModel.routeScore,
    });
  }

  if (
    policy.routing
      ?.useRouterFallbackOrder !== false
  ) {
    for (
      const fallback
      of routing?.fallbackModels || []
    ) {
      candidates.push({
        modelId:
          fallback.modelId,
        source:
          "router-fallback",
        routeScore:
          fallback.routeScore,
      });
    }
  }

  if (!candidates.length) {
    candidates.push({
      modelId:
        getTextGenerationModelId(
          conversation
        ),
      source:
        "active-model",
      routeScore:
        null,
    });
  }

  const unique = [];
  const seen = new Set();

  for (const candidate of candidates) {
    const modelId =
      String(
        candidate.modelId || ""
      ).trim();

    if (
      !modelId ||
      seen.has(modelId)
    ) {
      continue;
    }

    seen.add(modelId);

    unique.push({
      ...candidate,
      modelId,
    });
  }

  const maximumAttempts =
    Number(
      policy.recovery
        ?.maximumAttempts
    ) || 3;

  return {
    routing,
    models:
      unique.slice(
        0,
        maximumAttempts
      ),
  };
}

async function readRuntimeRecoveryStream(
  runtimeResponse,
  {
    modelId,
    generationId,
    response,
    state,
  }
) {
  if (!runtimeResponse.body) {
    throw new Error(
      `Model ${modelId} returned no response body.`
    );
  }

  const contentType =
    String(
      runtimeResponse.headers.get(
        "content-type"
      ) || ""
    ).toLowerCase();

  let accumulatedText = "";

  if (
    contentType.includes(
      "application/json"
    )
  ) {
    const body =
      await runtimeResponse.json();

    const content =
      extractTextGenerationDelta(
        body
      );

    if (content) {
      accumulatedText += content;

      writeTextGenerationEvent(
        response,
        "recovery-delta",
        {
          generationId,
          modelId,
          content,
        }
      );
    }

    return accumulatedText;
  }

  const reader =
    runtimeResponse.body
      .getReader();

  const decoder =
    new TextDecoder();

  let buffer = "";

  while (true) {
    const result =
      await reader.read();

    if (result.done) {
      break;
    }

    if (state.stopped) {
      throw new DOMException(
        "Generation stopped.",
        "AbortError"
      );
    }

    buffer += decoder.decode(
      result.value,
      {
        stream: true,
      }
    );

    const lines =
      buffer.split(/\r?\n/);

    buffer =
      lines.pop() || "";

    for (const rawLine of lines) {
      let line =
        rawLine.trim();

      if (
        !line ||
        line.startsWith(":")
      ) {
        continue;
      }

      if (
        line.startsWith("data:")
      ) {
        line =
          line
            .slice(5)
            .trim();
      }

      if (
        line === "[DONE]"
      ) {
        continue;
      }

      let payload = null;

      try {
        payload =
          JSON.parse(line);
      } catch {
        payload = line;
      }

      const content =
        extractTextGenerationDelta(
          payload
        );

      if (!content) {
        continue;
      }

      accumulatedText += content;

      writeTextGenerationEvent(
        response,
        "recovery-delta",
        {
          generationId,
          modelId,
          content,
        }
      );
    }
  }

  return accumulatedText;
}

/**
 * Should this turn go to the cloud instead of the local model?
 *
 * Only Work goes. Chat stays on the machine: the user keeps everything local on
 * purpose, and a key that is saved once should not quietly start sending every
 * ordinary question off the disk.
 */
async function generateWithRuntimeRecovery(
  conversationId,
  response,
  {
    requestedModelId = null,
    temperature = undefined,
    topP = undefined,
    maxTokens = undefined,
    response_format = null,
    responseFormat = null,
  } = {}
) {
  if (
    activeRecoveryGenerations.has(
      conversationId
    )
  ) {
    const error = new Error(
      "A recovery generation is already active for this conversation."
    );

    error.statusCode = 409;
    throw error;
  }

  const store =
    readTextChatStore();

  const conversation =
    findTextChatConversation(
      store,
      conversationId
    );

  if (!conversation) {
    const error = new Error(
      "Conversation was not found."
    );

    error.statusCode = 404;
    throw error;
  }

  const policy =
    readRuntimeRecoveryPolicy();

  const generationPolicy =
    readTextGenerationPolicy();

  const generationId =
    createTextChatId(
      "recovery-generation"
    );

  const modelOrder =
    buildRuntimeRecoveryModelOrder({
      conversation,
      requestedModelId,
    });

  if (!modelOrder.models.length) {
    const error = new Error(
      "No model is available for generation recovery."
    );

    error.statusCode = 409;
    throw error;
  }

  const state = {
    generationId,
    conversationId,
    status: "starting",
    stopped: false,
    activeController: null,
    attempts: [],
    startedAt:
      new Date().toISOString(),
    completedAt: null,
    successfulModelId: null,
  };

  activeRecoveryGenerations.set(
    conversationId,
    state
  );

  response.writeHead(
    200,
    {
      "content-type":
        "text/event-stream; charset=utf-8",
      "cache-control":
        "no-cache, no-transform",
      connection:
        "keep-alive",
      "x-accel-buffering":
        "no",
    }
  );

  response.flushHeaders?.();

  writeTextGenerationEvent(
    response,
    "recovery-start",
    {
      generationId,
      conversationId,
      modelOrder:
        modelOrder.models,
      taskDetection:
        modelOrder.routing
          ?.taskDetection ||
        null,
    }
  );

  try {
    for (
      let index = 0;
      index < modelOrder.models.length;
      index += 1
    ) {
      if (state.stopped) {
        break;
      }

      const candidate =
        modelOrder.models[index];

      const controller =
        new AbortController();

      state.activeController =
        controller;

      const attempt = {
        attempt:
          index + 1,
        modelId:
          candidate.modelId,
        source:
          candidate.source,
        routeScore:
          candidate.routeScore,
        status:
          "starting",
        startedAt:
          new Date().toISOString(),
        completedAt: null,
        errorType: null,
        error: null,
        responseCharacters: 0,
      };

      state.attempts.push(
        attempt
      );

      writeTextGenerationEvent(
        response,
        "recovery-attempt",
        {
          generationId,
          ...attempt,
        }
      );

      const timeoutMs =
        Number(
          policy.recovery
            ?.attemptTimeoutMs
        ) || 120000;

      const timeout =
        setTimeout(
          () => controller.abort(),
          timeoutMs
        );

      try {
        attempt.status =
          "generating";

        const runtimeResponse =
          await fetch(
            buildTextRuntimeUrl(
              generationPolicy.runtime
                ?.generationPath ||
              "/v1/chat/completions"
            ),
            {
              method: "POST",
              headers: {
                "content-type":
                  "application/json",
                accept:
                  "text/event-stream, application/json",
                "x-luke-model-id":
                  candidate.modelId,
                "x-luke-recovery-attempt":
                  String(index + 1),
              },
              body:
                JSON.stringify(
                  createTextGenerationPayload(
                    conversation,
                    {
                      modelId:
                        candidate.modelId,
                      autoRoute:
                        false,
                      temperature,
                      topP,
                      maxTokens,
                      response_format,
                      responseFormat,
                    }
                  )
                ),
              signal:
                controller.signal,
            }
          );

        if (!runtimeResponse.ok) {
          const errorText =
            await runtimeResponse.text();

          throw new Error(
            errorText ||
            `Model ${candidate.modelId} returned HTTP ${runtimeResponse.status}`
          );
        }

        const content =
          await readRuntimeRecoveryStream(
            runtimeResponse,
            {
              modelId:
                candidate.modelId,
              generationId,
              response,
              state,
            }
          );

        const normalizedContent =
          String(content || "")
            .trim();

        const minimumCharacters =
          Number(
            policy.response
              ?.minimumResponseCharacters
          ) || 1;

        if (
          normalizedContent.length <
          minimumCharacters
        ) {
          throw new Error(
            `Model ${candidate.modelId} returned an empty response.`
          );
        }

        attempt.status =
          "completed";

        attempt.completedAt =
          new Date().toISOString();

        recordModelHealthResult({
          modelId:
            candidate.modelId,
          success: true,
          source:
            "runtime-recovery",
        });

        attempt.responseCharacters =
          normalizedContent.length;

        state.status =
          "completed";

        state.completedAt =
          new Date().toISOString();

        state.successfulModelId =
          candidate.modelId;

        const saved =
          appendTextChatMessage(
            conversationId,
            {
              role:
                "assistant",
              content:
                normalizedContent,
              modelId:
                candidate.modelId,
              metadata: {
                source:
                  "runtime-failure-recovery",
                generationId,
                autosaved: true,
                recoveryUsed:
                  index > 0,
                successfulAttempt:
                  index + 1,
                primaryModelId:
                  modelOrder.models[0]
                    ?.modelId ||
                  candidate.modelId,
                successfulModelId:
                  candidate.modelId,
                attemptHistory:
                  state.attempts.map(
                    (item) => ({
                      attempt:
                        item.attempt,
                      modelId:
                        item.modelId,
                      source:
                        item.source,
                      status:
                        item.status,
                      errorType:
                        item.errorType,
                      error:
                        item.error,
                      responseCharacters:
                        item.responseCharacters,
                    })
                  ),
              },
            }
          );

        writeTextGenerationEvent(
          response,
          "recovery-complete",
          {
            generationId,
            conversationId,
            content:
              normalizedContent,
            successfulModelId:
              candidate.modelId,
            successfulAttempt:
              index + 1,
            fallbackUsed:
              index > 0,
            attempts:
              state.attempts,
            message:
              saved?.message ||
              null,
          }
        );

        return;
      } catch (error) {
        const stopped =
          state.stopped ||
          error?.name ===
            "AbortError" &&
          state.stopped;

        if (stopped) {
          attempt.status =
            "stopped";

          attempt.completedAt =
            new Date().toISOString();

          break;
        }

        const errorType =
          classifyRuntimeRecoveryError(
            error
          );

        attempt.status =
          "failed";

        attempt.completedAt =
          new Date().toISOString();

        attempt.errorType =
          errorType;

        attempt.error =
          error instanceof Error
            ? error.message
            : String(error);

        recordModelHealthResult({
          modelId:
            candidate.modelId,
          success: false,
          errorType,
          error:
            attempt.error,
          source:
            "runtime-recovery",
        });

        writeTextGenerationEvent(
          response,
          "recovery-failed-attempt",
          {
            generationId,
            attempt:
              attempt.attempt,
            modelId:
              attempt.modelId,
            errorType:
              attempt.errorType,
            error:
              attempt.error,
            hasNextModel:
              index + 1 <
              modelOrder.models.length,
          }
        );

        if (
          !shouldContinueRuntimeRecovery(
            errorType
          )
        ) {
          break;
        }

        if (
          index + 1 <
          modelOrder.models.length
        ) {
          const retryDelayMs =
            Number(
              policy.recovery
                ?.retryDelayMs
            ) || 350;

          if (retryDelayMs > 0) {
            await delayRuntimeRecovery(
              retryDelayMs
            );
          }
        }
      } finally {
        clearTimeout(timeout);

        state.activeController =
          null;
      }
    }

    if (state.stopped) {
      state.status =
        "stopped";

      state.completedAt =
        new Date().toISOString();

      writeTextGenerationEvent(
        response,
        "recovery-stopped",
        {
          generationId,
          conversationId,
          attempts:
            state.attempts,
        }
      );

      return;
    }

    state.status =
      "failed";

    state.completedAt =
      new Date().toISOString();

    writeTextGenerationEvent(
      response,
      "recovery-exhausted",
      {
        generationId,
        conversationId,
        error:
          "All routed models failed.",
        attempts:
          state.attempts,
      }
    );
  } finally {
    activeRecoveryGenerations.delete(
      conversationId
    );

    if (!response.writableEnded) {
      response.end();
    }
  }
}

function stopRuntimeRecoveryGeneration(
  conversationId
) {
  const state =
    activeRecoveryGenerations.get(
      conversationId
    );

  if (!state) {
    return {
      stopped: false,
      reason:
        "No active recovery generation.",
    };
  }

  state.stopped = true;
  state.status =
    "stopping";

  state.activeController
    ?.abort();

  return {
    stopped: true,
    generationId:
      state.generationId,
    attempts:
      state.attempts.length,
  };
}


// LUKE_AI_MODEL_HEALTH_CIRCUIT_BREAKER_V1
const modelHealthPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "model-health-policy.json"
);

const modelHealthStorePath = path.join(
  ROOT,
  "app",
  "runtime-state",
  "text-chat",
  "model-health.json"
);

function readModelHealthPolicy() {
  return readJsonFileStrict(
    modelHealthPolicyPath,
    "Model health policy"
  );
}

function createInitialModelHealthStore() {
  return {
    schemaVersion: 1,
    updatedAt: null,
    models: {},
    events: [],
  };
}

function readModelHealthStore() {
  if (!fs.existsSync(modelHealthStorePath)) {
    const initial =
      createInitialModelHealthStore();

    writeJsonFileAtomic(
      modelHealthStorePath,
      initial
    );

    return initial;
  }

  return readJsonFileStrict(
    modelHealthStorePath,
    "Model health store"
  );
}

function writeModelHealthStore(store) {
  store.updatedAt =
    new Date().toISOString();

  writeJsonFileAtomic(
    modelHealthStorePath,
    store
  );
}

function createInitialModelHealthEntry(
  modelId
) {
  return {
    modelId,
    circuitState: "closed",
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    totalAttempts: 0,
    totalSuccesses: 0,
    totalFailures: 0,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastErrorType: null,
    lastError: null,
    openedAt: null,
    nextProbeAt: null,
    halfOpenAttempts: 0,
    recentResults: [],
  };
}

function normalizeModelHealthEntry(
  modelId,
  entry
) {
  return {
    ...createInitialModelHealthEntry(
      modelId
    ),
    ...(entry || {}),
    modelId,
  };
}

function calculateModelHealthMetrics(
  entry
) {
  const recentResults =
    Array.isArray(entry.recentResults)
      ? entry.recentResults
      : [];

  const successes =
    recentResults.filter(
      (result) =>
        result.success === true
    ).length;

  const failures =
    recentResults.length -
    successes;

  const successRate =
    recentResults.length > 0
      ? successes /
        recentResults.length
      : 1;

  return {
    sampleCount:
      recentResults.length,
    recentSuccesses:
      successes,
    recentFailures:
      failures,
    successRate:
      Number(
        successRate.toFixed(4)
      ),
  };
}

function refreshCircuitStateByTime(
  entry
) {
  if (
    entry.circuitState !== "open" ||
    !entry.nextProbeAt
  ) {
    return entry;
  }

  const nextProbeTime =
    new Date(
      entry.nextProbeAt
    ).getTime();

  if (
    Number.isFinite(nextProbeTime) &&
    Date.now() >= nextProbeTime
  ) {
    entry.circuitState =
      "half-open";

    entry.halfOpenAttempts = 0;
  }

  return entry;
}

function getModelHealthEntry(
  modelId
) {
  const store =
    readModelHealthStore();

  const entry =
    normalizeModelHealthEntry(
      modelId,
      store.models?.[modelId]
    );

  refreshCircuitStateByTime(
    entry
  );

  store.models[modelId] =
    entry;

  writeModelHealthStore(store);

  return {
    store,
    entry,
  };
}

function recordModelHealthResult({
  modelId,
  success,
  errorType = null,
  error = null,
  source = "runtime-generation",
}) {
  const policy =
    readModelHealthPolicy();

  const store =
    readModelHealthStore();

  const entry =
    normalizeModelHealthEntry(
      modelId,
      store.models?.[modelId]
    );

  refreshCircuitStateByTime(
    entry
  );

  const now =
    new Date().toISOString();

  entry.totalAttempts += 1;
  entry.lastAttemptAt = now;

  if (success) {
    entry.totalSuccesses += 1;
    entry.consecutiveSuccesses += 1;
    entry.consecutiveFailures = 0;
    entry.lastSuccessAt = now;
    entry.lastErrorType = null;
    entry.lastError = null;

    if (
      entry.circuitState ===
        "half-open" ||
      entry.circuitState ===
        "open"
    ) {
      const successThreshold =
        Number(
          policy.circuitBreaker
            ?.successThresholdToClose
        ) || 1;

      if (
        entry.consecutiveSuccesses >=
        successThreshold
      ) {
        entry.circuitState =
          "closed";

        entry.openedAt = null;
        entry.nextProbeAt = null;
        entry.halfOpenAttempts = 0;
      }
    }
  } else {
    entry.totalFailures += 1;
    entry.consecutiveFailures += 1;
    entry.consecutiveSuccesses = 0;
    entry.lastFailureAt = now;
    entry.lastErrorType =
      errorType;
    entry.lastError =
      error;

    const failureThreshold =
      Number(
        policy.circuitBreaker
          ?.failureThreshold
      ) || 3;

    if (
      entry.circuitState ===
        "half-open" ||
      entry.consecutiveFailures >=
        failureThreshold
    ) {
      const cooldownMs =
        Number(
          policy.circuitBreaker
            ?.cooldownMs
        ) || 300000;

      entry.circuitState =
        "open";

      entry.openedAt = now;

      entry.nextProbeAt =
        new Date(
          Date.now() +
          cooldownMs
        ).toISOString();

      entry.halfOpenAttempts = 0;
    }
  }

  const rollingWindowSize =
    Number(
      policy.health
        ?.rollingWindowSize
    ) || 50;

  entry.recentResults = [
    ...(entry.recentResults || []),
    {
      success:
        success === true,
      errorType,
      createdAt: now,
    },
  ].slice(
    -rollingWindowSize
  );

  const event = {
    id:
      createTextChatId(
        "model-health"
      ),
    modelId,
    success:
      success === true,
    errorType,
    error,
    source,
    circuitState:
      entry.circuitState,
    createdAt: now,
  };

  store.models[modelId] =
    entry;

  store.events.push(event);

  const maximumEvents =
    Number(
      policy.health
        ?.maximumEvents
    ) || 10000;

  store.events =
    store.events.slice(
      -maximumEvents
    );

  writeModelHealthStore(store);

  return {
    entry: {
      ...entry,
      metrics:
        calculateModelHealthMetrics(
          entry
        ),
    },
    event,
  };
}

function isModelCircuitAvailable(
  modelId
) {
  const policy =
    readModelHealthPolicy();

  const {
    store,
    entry,
  } = getModelHealthEntry(
    modelId
  );

  if (
    entry.circuitState ===
    "closed"
  ) {
    return {
      available: true,
      probe: false,
      entry,
    };
  }

  if (
    entry.circuitState ===
      "half-open" &&
    policy.routing
      ?.allowHalfOpenProbe !==
      false
  ) {
    const maximumAttempts =
      Number(
        policy.circuitBreaker
          ?.halfOpenMaximumAttempts
      ) || 1;

    if (
      Number(
        entry.halfOpenAttempts
      ) < maximumAttempts
    ) {
      entry.halfOpenAttempts =
        Number(
          entry.halfOpenAttempts
        ) + 1;

      store.models[modelId] =
        entry;

      writeModelHealthStore(
        store
      );

      return {
        available: true,
        probe: true,
        entry,
      };
    }
  }

  return {
    available: false,
    probe: false,
    entry,
  };
}

function resetModelCircuit(
  modelId
) {
  const store =
    readModelHealthStore();

  const previous =
    normalizeModelHealthEntry(
      modelId,
      store.models?.[modelId]
    );

  const reset = {
    ...previous,
    circuitState: "closed",
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    openedAt: null,
    nextProbeAt: null,
    halfOpenAttempts: 0,
    lastErrorType: null,
    lastError: null,
  };

  store.models[modelId] =
    reset;

  store.events.push({
    id:
      createTextChatId(
        "model-health-reset"
      ),
    modelId,
    success: true,
    errorType: null,
    error: null,
    source:
      "manual-circuit-reset",
    circuitState:
      "closed",
    createdAt:
      new Date().toISOString(),
  });

  writeModelHealthStore(
    store
  );

  return {
    ...reset,
    metrics:
      calculateModelHealthMetrics(
        reset
      ),
  };
}

function getModelHealthSummary() {
  const store =
    readModelHealthStore();

  let changed = false;

  const models =
    Object.entries(
      store.models || {}
    )
      .map(
        ([
          modelId,
          rawEntry,
        ]) => {
          const entry =
            normalizeModelHealthEntry(
              modelId,
              rawEntry
            );

          const previousState =
            entry.circuitState;

          refreshCircuitStateByTime(
            entry
          );

          if (
            previousState !==
            entry.circuitState
          ) {
            changed = true;
          }

          store.models[modelId] =
            entry;

          return {
            ...entry,
            metrics:
              calculateModelHealthMetrics(
                entry
              ),
          };
        }
      )
      .sort(
        (left, right) => {
          const stateOrder = {
            open: 0,
            "half-open": 1,
            closed: 2,
          };

          return (
            stateOrder[
              left.circuitState
            ] -
              stateOrder[
                right.circuitState
              ] ||
            right.totalFailures -
              left.totalFailures
          );
        }
      );

  if (changed) {
    writeModelHealthStore(
      store
    );
  }

  return {
    updatedAt:
      store.updatedAt,
    models,
    eventCount:
      store.events?.length || 0,
    openCircuitCount:
      models.filter(
        (model) =>
          model.circuitState ===
          "open"
      ).length,
    halfOpenCircuitCount:
      models.filter(
        (model) =>
          model.circuitState ===
          "half-open"
      ).length,
  };
}

// LUKE_AI_RUNTIME_SUPERVISOR_BOOTSTRAP_V3
const textRuntimeSupervisor =
  new TextRuntimeSupervisor({
    root: ROOT,
    policyPath: path.join(
      ROOT,
      "app",
      "config",
      "text-chat",
      "runtime-supervisor-policy.json"
    ),
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "text-chat",
      "runtime-supervisor.json"
    ),
  });

textRuntimeSupervisor.startMonitoring();


// LUKE_AI_RUNTIME_SUPERVISOR_SETTINGS_API_V1
const runtimeSupervisorPolicyPath = path.join(
  ROOT,
  "app",
  "config",
  "text-chat",
  "runtime-supervisor-policy.json"
);

function normalizeRuntimeSupervisorPolicy(
  input
) {
  const current =
    readJsonFileStrict(
      runtimeSupervisorPolicyPath,
      "Runtime supervisor policy"
    );

  const source =
    input &&
    typeof input === "object"
      ? input
      : {};

  const runtime =
    source.runtime &&
    typeof source.runtime === "object"
      ? source.runtime
      : {};

  const supervision =
    source.supervision &&
    typeof source.supervision === "object"
      ? source.supervision
      : {};

  const restart =
    source.restart &&
    typeof source.restart === "object"
      ? source.restart
      : {};

  const command =
    String(
      runtime.command ??
      current.runtime?.command ??
      ""
    ).trim();

  const workingDirectory =
    String(
      runtime.workingDirectory ??
      current.runtime
        ?.workingDirectory ??
      "."
    ).trim() || ".";

  const healthUrl =
    String(
      runtime.healthUrl ??
      current.runtime?.healthUrl ??
      ""
    ).trim();

  const argumentsValue =
    Array.isArray(runtime.arguments)
      ? runtime.arguments
          .map(
            (value) =>
              String(value)
          )
      : (
          current.runtime
            ?.arguments || []
        );

  if (
    command.includes("\n") ||
    command.includes("\r") ||
    command.includes("\0")
  ) {
    const error = new Error(
      "Runtime command contains invalid characters."
    );

    error.statusCode = 400;
    throw error;
  }

  if (
    healthUrl &&
    !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/.*)?$/i
      .test(healthUrl)
  ) {
    const error = new Error(
      "Health URL must use localhost or 127.0.0.1."
    );

    error.statusCode = 400;
    throw error;
  }

  const clampNumber = (
    value,
    fallback,
    minimum,
    maximum
  ) => {
    const parsed =
      Number(value);

    if (!Number.isFinite(parsed)) {
      return fallback;
    }

    return Math.max(
      minimum,
      Math.min(
        maximum,
        Math.round(parsed)
      )
    );
  };

  return {
    ...current,
    enabled:
      source.enabled !==
      undefined
        ? Boolean(source.enabled)
        : current.enabled !== false,
    supervision: {
      ...(current.supervision || {}),
      autoStart:
        supervision.autoStart !==
        undefined
          ? Boolean(
              supervision.autoStart
            )
          : Boolean(
              current.supervision
                ?.autoStart
            ),
      autoRestart:
        supervision.autoRestart !==
        undefined
          ? Boolean(
              supervision.autoRestart
            )
          : current.supervision
              ?.autoRestart !== false,
      healthCheckIntervalMs:
        clampNumber(
          supervision
            .healthCheckIntervalMs,
          Number(
            current.supervision
              ?.healthCheckIntervalMs
          ) || 5000,
          1000,
          300000
        ),
      healthCheckTimeoutMs:
        clampNumber(
          supervision
            .healthCheckTimeoutMs,
          Number(
            current.supervision
              ?.healthCheckTimeoutMs
          ) || 3000,
          500,
          60000
        ),
      maximumConsecutiveFailures:
        clampNumber(
          supervision
            .maximumConsecutiveFailures,
          Number(
            current.supervision
              ?.maximumConsecutiveFailures
          ) || 5,
          1,
          50
        ),
      suspendDurationMs:
        clampNumber(
          supervision
            .suspendDurationMs,
          Number(
            current.supervision
              ?.suspendDurationMs
          ) || 600000,
          1000,
          86400000
        ),
    },
    restart: {
      ...(current.restart || {}),
      initialDelayMs:
        clampNumber(
          restart.initialDelayMs,
          Number(
            current.restart
              ?.initialDelayMs
          ) || 1000,
          100,
          60000
        ),
      maximumDelayMs:
        clampNumber(
          restart.maximumDelayMs,
          Number(
            current.restart
              ?.maximumDelayMs
          ) || 30000,
          1000,
          600000
        ),
      backoffMultiplier:
        Math.max(
          1,
          Math.min(
            10,
            Number(
              restart
                .backoffMultiplier ??
              current.restart
                ?.backoffMultiplier ??
              2
            )
          )
        ),
    },
    runtime: {
      ...(current.runtime || {}),
      healthUrl,
      workingDirectory,
      command,
      arguments:
        argumentsValue,
      environment:
        current.runtime
          ?.environment || {},
      inheritEnvironment:
        runtime.inheritEnvironment !==
        undefined
          ? Boolean(
              runtime.inheritEnvironment
            )
          : current.runtime
              ?.inheritEnvironment !==
              false,
    },
    security: {
      ...(current.security || {}),
      terminateOnlyOwnedProcess:
        true,
      allowShellCommand:
        false,
      writePidToState:
        true,
    },
  };
}

function writeRuntimeSupervisorPolicy(
  policy
) {
  writeJsonFileAtomic(
    runtimeSupervisorPolicyPath,
    policy
  );

  return policy;
}

// LUKE_AI_RUNTIME_INSTALL_QUEUE_BOOTSTRAP_V2
const runtimeInstallQueue =
  new RuntimeInstallQueue({
    root: ROOT,
    policyPath: path.join(
      ROOT,
      "app",
      "config",
      "text-chat",
      "runtime-install-policy.json"
    ),
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "text-chat",
      "runtime-install-queue.json"
    ),
  });

// LUKE_AI_STORAGE_DESTINATION_BOOTSTRAP_V2
const storageDestinationManager =
  new StorageDestinationManager({
    root: ROOT,
    policyPath: path.join(
      ROOT,
      "app",
      "config",
      "storage",
      "storage-destination-policy.json"
    ),
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-destination-state.json"
    ),
  });

// LUKE_AI_UNIFIED_STORAGE_PROVIDER_BOOTSTRAP_V1
const unifiedStorageProviderCore =
  new UnifiedStorageProviderCore({
    configPath: path.join(
      ROOT,
      "app",
      "config",
      "storage",
      "storage-providers.json"
    ),
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-provider-state.json"
    ),
  });

// LUKE_AI_STORAGE_KEYCHAIN_BOOTSTRAP_V1
const storageCredentialVault =
  new MacOSKeychainCredentialVault();

// LUKE_AI_S3_COMPATIBLE_STORAGE_BOOTSTRAP_V2
const s3CompatibleStorageAdapter =
  new S3CompatibleStorageAdapter({
    providerCore:
      unifiedStorageProviderCore,
    credentialVault:
      storageCredentialVault,
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "s3-transfer-state.json"
    ),
  });

// LUKE_AI_UNIFIED_STORAGE_TRANSFER_QUEUE_BOOTSTRAP_V2
// LUKE_AI_STORAGE_HEALTH_SCORER_BOOTSTRAP_V2
const storageHealthScorer =
  new StorageHealthScorer({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-health-score.json"
    ),
    providerCore:
      unifiedStorageProviderCore,
  });

// LUKE_AI_STORAGE_POLICY_BOOTSTRAP_V2
const storagePolicyManager =
  new StoragePolicyManager({
    configPath: path.join(
      ROOT,
      "app",
      "config",
      "storage",
      "storage-policy-profiles.json"
    ),
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-policy-state.json"
    ),
    healthScorer:
      storageHealthScorer,
  });

// LUKE_AI_STORAGE_WORKLOAD_DETECTOR_BOOTSTRAP_V2
const storageWorkloadDetector =
  new StorageWorkloadDetector({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-workload-detection.json"
    ),
  });

// LUKE_AI_STORAGE_CAPACITY_BOOTSTRAP_V1
const storageCapacityManager =
  new StorageCapacityManager({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-capacity-state.json"
    ),
    healthScorer:
      storageHealthScorer,
    policyManager:
      storagePolicyManager,
  });

// LUKE_AI_STORAGE_LIFECYCLE_BOOTSTRAP_V2
const storageLifecycleManager =
  new StorageLifecycleManager({
    configPath: path.join(
      ROOT,
      "app",
      "config",
      "storage",
      "storage-lifecycle-rules.json"
    ),
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-lifecycle-state.json"
    ),
    workloadDetector:
      storageWorkloadDetector,
  });

const unifiedStorageTransferQueue =
  new UnifiedStorageTransferQueue({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "unified-transfer-queue.json"
    ),
    providerCore:
      unifiedStorageProviderCore,
    s3Adapter:
      s3CompatibleStorageAdapter,
    healthScorer:
      storageHealthScorer,
    policyManager:
      storagePolicyManager,
    workloadDetector:
      storageWorkloadDetector,
    capacityManager:
      storageCapacityManager,
    maxConcurrent: 1,
  });

// LUKE_AI_STORAGE_SAFE_ARCHIVE_BOOTSTRAP_V2
const storageSafeArchiveManager =
  new StorageSafeArchiveManager({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-safe-archive-state.json"
    ),
    transferQueue:
      unifiedStorageTransferQueue,
  });

// LUKE_AI_STORAGE_ARCHIVE_RESTORE_BOOTSTRAP_V2
const storageArchiveRestoreManager =
  new StorageArchiveRestoreManager({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-archive-restore-state.json"
    ),
    safeArchiveManager:
      storageSafeArchiveManager,
    transferQueue:
      unifiedStorageTransferQueue,
  });

// LUKE_AI_STORAGE_INTEGRITY_BOOTSTRAP_V2
const storageIntegrityScanner =
  new StorageIntegrityScanner({
    configPath: path.join(
      ROOT,
      "app",
      "config",
      "storage",
      "storage-integrity-settings.json"
    ),
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-integrity-state.json"
    ),
    safeArchiveManager:
      storageSafeArchiveManager,
    restoreManager:
      storageArchiveRestoreManager,
  });

// LUKE_AI_DEEP_CLOUD_INTEGRITY_BOOTSTRAP_V1
const storageDeepCloudIntegrityManager =
  new StorageDeepCloudIntegrityManager({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-deep-cloud-integrity-state.json"
    ),
    safeArchiveManager:
      storageSafeArchiveManager,
    s3Adapter:
      s3CompatibleStorageAdapter,
  });

// LUKE_AI_STORAGE_AVAILABILITY_WATCHER_BOOTSTRAP_V2
const storageAvailabilityWatcher =
  new StorageAvailabilityWatcher({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-availability-watcher.json"
    ),
    providerCore:
      unifiedStorageProviderCore,
    transferQueue:
      unifiedStorageTransferQueue,
  });



// LUKE_AI_STORAGE_DISASTER_RECOVERY_BOOTSTRAP_V1
const storageDisasterRecoveryDashboard =
  new StorageDisasterRecoveryDashboard({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-disaster-recovery-state.json"
    ),

    healthScorer:
      storageHealthScorer,

    capacityManager:
      storageCapacityManager,

    lifecycleManager:
      storageLifecycleManager,

    safeArchiveManager:
      storageSafeArchiveManager,

    restoreManager:
      storageArchiveRestoreManager,

    integrityScanner:
      storageIntegrityScanner,

    deepCloudIntegrityManager:
      storageDeepCloudIntegrityManager,

    availabilityWatcher:
      storageAvailabilityWatcher,

    providerCore:
      unifiedStorageProviderCore,
  });

// LUKE_AI_STORAGE_RECOVERY_RUNBOOK_BOOTSTRAP_V1
const storageRecoveryRunbookManager =
  new StorageRecoveryRunbookManager({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-recovery-runbook-state.json"
    ),
    disasterRecoveryDashboard:
      storageDisasterRecoveryDashboard,
  });

// LUKE_AI_STORAGE_RECOVERY_SIMULATION_BOOTSTRAP_V1
const storageRecoverySimulationManager =
  new StorageRecoverySimulationManager({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-recovery-simulation-state.json"
    ),
  });

// LUKE_AI_STORAGE_RECOVERY_READINESS_CERTIFIER_BOOTSTRAP_V1
const storageRecoveryReadinessCertifier =
  new StorageRecoveryReadinessCertifier({
    statePath: path.join(
      ROOT,
      "app",
      "runtime-state",
      "storage",
      "storage-recovery-readiness-certification.json"
    ),

    disasterRecoveryDashboard:
      storageDisasterRecoveryDashboard,

    recoveryRunbookManager:
      storageRecoveryRunbookManager,

    recoverySimulationManager:
      storageRecoverySimulationManager,
  });







storageAvailabilityWatcher.start();

// Compatibility namespaces third-party image tools call. These are data for a
// CORS decision, not route declarations: written as `startsWith("/v1/")`
// inline, the route-shadow checker reads them as an earlier prefix that
// swallows the exact /v1/chat/completions gateway declared later.
const COMPAT_PREFIXES = ["/v1/", "/sdapi/", "/tts-outputs/"];

const handleRequest = async (req, res) => {
  // Cross-origin access belongs to the compatibility endpoints that third-party
  // image tools call, and nowhere else. The interface is served by this same
  // server, so it is same-origin and needs no CORS header at all — while a
  // wildcard on every answer let any page the user happened to visit preflight,
  // POST JSON to the local API, and read the response back. Measured: OPTIONS
  // on /api/restart-backend answered 204 with Allow-Origin *, Allow-Headers
  // Content-Type and Allow-Methods GET,POST for an arbitrary Origin.
  const requestPathname = String(req.url || "/").split("?")[0];
  const crossOriginAllowed = COMPAT_PREFIXES.some((prefix) => requestPathname.startsWith(prefix));

  if (crossOriginAllowed) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }

  // LUKE_AI_LAN_PAIRING_GUARD_V1 — the server binds 0.0.0.0 so a phone on the
  // same network can reach the UI, but every /api route stays default-deny for
  // non-loopback callers until the owner pairs that device from this machine.
  // Loopback (and therefore every validation suite) is always trusted.
  const lanDecision = lanPairing.authorize(req, requestPathname);
  if (!lanDecision.allowed) {
    return json(res, 403, { ok: false, error: lanDecision.reason });
  }

    if (String(req.url || "").split("?")[0] === "/api/llm/archive-markdown") {
      lukeArchiveChatMarkdown(req, res, require("path").join(__dirname, "..", ".."));
      return;
    }

  // LUKE_AI_RUNTIME_SUPERVISOR_ROUTES_V3

  // LUKE_AI_RUNTIME_AUTO_DETECTION_API_V3
  // LUKE_AI_RUNTIME_ONE_CLICK_INSTALL_API_V2

  // LUKE_AI_RUNTIME_INSTALL_PREFLIGHT_API_V2
  // LUKE_AI_STORAGE_DESTINATION_MANAGER_API_V2

  // LUKE_AI_STORAGE_SETTINGS_API_V2

  // LUKE_AI_UNIFIED_STORAGE_PROVIDER_API_V1

  // LUKE_AI_STORAGE_KEYCHAIN_API_V1

  // POST /api/storage/credentials
  // LUKE_AI_STORAGE_INTEGRITY_API_V2

  // LUKE_AI_DEEP_CLOUD_INTEGRITY_API_V1

  // LUKE_AI_STORAGE_DISASTER_RECOVERY_API_V1

  // LUKE_AI_STORAGE_RECOVERY_RUNBOOK_API_V1

  // LUKE_AI_STORAGE_RECOVERY_SIMULATION_API_V1

  // LUKE_AI_STORAGE_RECOVERY_READINESS_CERTIFIER_API_V1

  if (
    req.url === "/api/storage/recovery-certification" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      certification:
        storageRecoveryReadinessCertifier
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/recovery-certification/run" &&
    req.method === "POST"
  ) {
    try {
      const certification =
        storageRecoveryReadinessCertifier
          .certify();

      return json(res, 200, {
        ok: true,
        certification,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/recovery-simulation" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      simulation:
        storageRecoverySimulationManager
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/recovery-simulation/run" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        storageRecoverySimulationManager
          .runScenario(
            body.scenarioId
          );

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/recovery-simulation/run-all" &&
    req.method === "POST"
  ) {
    try {
      const result =
        storageRecoverySimulationManager
          .runAll();

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(res, error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/recovery-runbook" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        recoveryRunbook:
          storageRecoveryRunbookManager
            .getStatus(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/recovery-runbook/refresh" &&
    req.method === "POST"
  ) {
    try {
      const runbook =
        storageRecoveryRunbookManager
          .createRunbook();

      return json(res, 200, {
        ok: true,
        runbook,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/disaster-recovery" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        disasterRecovery:
          storageDisasterRecoveryDashboard
            .getStatus(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/disaster-recovery/refresh" &&
    req.method === "POST"
  ) {
    try {
      const summary =
        storageDisasterRecoveryDashboard
          .generateSummary();

      return json(res, 200, {
        ok: true,
        summary,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/integrity/cloud" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      cloudIntegrity:
        storageDeepCloudIntegrityManager
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/integrity/cloud/verify" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const storage =
        storageDestinationManager
          .resolveActiveDestination();

      const verification =
        await storageDeepCloudIntegrityManager
          .verifyArchive({
            archiveId:
              body.archiveId,
            approvedRoot:
              storage.destination.path,
          });

      return json(res, 200, {
        ok: true,
        verification,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/integrity/cloud/alerts/acknowledge" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const alert =
        storageDeepCloudIntegrityManager
          .acknowledgeAlert(
            body.alertId
          );

      return json(res, 200, {
        ok: true,
        alert,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/integrity" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      integrity:
        storageIntegrityScanner
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/integrity/scan" &&
    req.method === "POST"
  ) {
    try {
      const scan =
        await storageIntegrityScanner
          .runScan();

      return json(res, 200, {
        ok: true,
        scan,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/integrity/scheduler/start" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const scheduler =
        storageIntegrityScanner
          .startScheduler(
            body.intervalMinutes ||
            null
          );

      return json(res, 200, {
        ok: true,
        scheduler,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/integrity/scheduler/stop" &&
    req.method === "POST"
  ) {
    const scheduler =
      storageIntegrityScanner
        .stopScheduler();

    return json(res, 200, {
      ok: true,
      scheduler,
    });
  }

  if (
    req.url === "/api/storage/credentials" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const providerId =
        String(
          body.providerId || ""
        ).trim();

      if (!providerId) {
        return json(res, 400, {
          ok: false,
          error:
            "providerId is required",
        });
      }

      const saved =
        await storageCredentialVault
          .save({
            reference:
              body.credentialReference ||
              null,
            providerId,
            credential:
              body.credential,
          });

      const provider =
        unifiedStorageProviderCore
          .setCredentialReference({
            providerId,
            credentialReference:
              saved.reference,
          });

      return json(res, 200, {
        ok: true,
        credential: saved,
        provider,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/credentials/status
  if (
    req.url === "/api/storage/credentials/status" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const reference =
        String(
          body.credentialReference || ""
        ).trim();

      if (!reference) {
        return json(res, 400, {
          ok: false,
          error:
            "credentialReference is required",
        });
      }

      const credential =
        await storageCredentialVault
          .getSummary(
            reference
          );

      return json(res, 200, {
        ok: true,
        credential,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/credentials/delete
  if (
    req.url === "/api/storage/credentials/delete" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const providerId =
        String(
          body.providerId || ""
        ).trim();

      const reference =
        String(
          body.credentialReference || ""
        ).trim();

      if (
        !providerId ||
        !reference
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "providerId and credentialReference are required",
        });
      }

      const deleted =
        await storageCredentialVault
          .delete(reference);

      const provider =
        unifiedStorageProviderCore
          .clearCredentialReference(
            providerId
          );

      return json(res, 200, {
        ok: true,
        deleted,
        provider,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // LUKE_AI_S3_COMPATIBLE_STORAGE_API_V2

  if (
    req.url === "/api/storage/s3/test" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        await s3CompatibleStorageAdapter
          .testConnection(
            String(
              body.providerId || ""
            ).trim()
          );

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/s3/upload" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        await s3CompatibleStorageAdapter
          .uploadFile({
            providerId:
              body.providerId,
            sourcePath:
              body.sourcePath,
            objectKey:
              body.objectKey ||
              null,
            contentType:
              body.contentType ||
              null,
          });

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/s3/download" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const storage =
        storageDestinationManager
          .resolveActiveDestination();

      const result =
        await s3CompatibleStorageAdapter
          .downloadFile({
            providerId:
              body.providerId,
            objectKey:
              body.objectKey,
            destinationPath:
              body.destinationPath,
            approvedRoot:
              storage.destination.path,
          });

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/s3/delete-request" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const confirmation =
        s3CompatibleStorageAdapter
          .requestDelete({
            providerId:
              body.providerId,
            objectKey:
              body.objectKey,
          });

      return json(res, 200, {
        ok: true,
        confirmation,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/s3/delete-confirm" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        await s3CompatibleStorageAdapter
          .confirmDelete({
            confirmationId:
              body.confirmationId,
          });

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/s3/delete-cancel" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        s3CompatibleStorageAdapter
          .cancelDelete({
            confirmationId:
              body.confirmationId,
          });

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/s3/status" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      storage:
        s3CompatibleStorageAdapter
          .getStatus(),
    });
  }

  // LUKE_AI_UNIFIED_STORAGE_TRANSFER_QUEUE_API_V2

  // LUKE_AI_STORAGE_AVAILABILITY_WATCHER_API_V2

  if (
    req.url === "/api/storage/watcher" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      watcher:
        storageAvailabilityWatcher
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/watcher/scan" &&
    req.method === "POST"
  ) {
    try {
      const result =
        await storageAvailabilityWatcher
          .scan();

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/watcher/start" &&
    req.method === "POST"
  ) {
    return json(res, 200, {
      ok: true,
      watcher:
        storageAvailabilityWatcher
          .setEnabled(true),
    });
  }

  if (
    req.url === "/api/storage/watcher/stop" &&
    req.method === "POST"
  ) {
    return json(res, 200, {
      ok: true,
      watcher:
        storageAvailabilityWatcher
          .setEnabled(false),
    });
  }

  if (
    req.url === "/api/storage/watcher/interval" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      return json(res, 200, {
        ok: true,
        watcher:
          storageAvailabilityWatcher
            .setIntervalMs(
              body.intervalMs
            ),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // LUKE_AI_STORAGE_HEALTH_SCORER_API_V2

  if (
    req.url === "/api/storage/health" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      health:
        storageHealthScorer
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/health/evaluate" &&
    req.method === "POST"
  ) {
    try {
      const providers =
        storageHealthScorer
          .evaluateAll();

      return json(res, 200, {
        ok: true,
        providers,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/health/select" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const selected =
        storageHealthScorer
          .selectBestProvider({
            capability:
              body.capability ||
              "write",
          });

      return json(res, 200, {
        ok: true,
        selected,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // LUKE_AI_STORAGE_POLICY_API_V2

  if (
    req.url === "/api/storage/policies" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      policies:
        storagePolicyManager
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/policies/select" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        storagePolicyManager
          .selectForWorkload({
            workloadType:
              body.workloadType ||
              "models",
            capability:
              body.capability ||
              "write",
          });

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // LUKE_AI_STORAGE_WORKLOAD_DETECTOR_API_V2

  if (
    req.url === "/api/storage/workload" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      workload:
        storageWorkloadDetector
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/workload/detect" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const detection =
        storageWorkloadDetector
          .detect({
            sourcePath:
              body.sourcePath,
            workloadType:
              body.workloadType ||
              null,
            manualOverride:
              Boolean(
                body.manualOverride
              ),
          });

      return json(res, 200, {
        ok: true,
        detection,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // LUKE_AI_STORAGE_CAPACITY_API_V1

  if (
    req.url === "/api/storage/capacity" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      capacity:
        storageCapacityManager
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/capacity/forecast" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const forecast =
        storageCapacityManager
          .forecast({
            workloadType:
              body.workloadType ||
              "temporary",
            sourcePath:
              body.sourcePath ||
              null,
            requiredBytes:
              body.requiredBytes ??
              null,
          });

      return json(res, 200, {
        ok: true,
        forecast,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // LUKE_AI_STORAGE_LIFECYCLE_API_V2

  if (
    req.url === "/api/storage/lifecycle" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      lifecycle:
        storageLifecycleManager
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/lifecycle/plan" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      // Without this, a missing rootPath reaches path.join inside the manager
      // and comes back as a Node internals error: a 500 that reads like a
      // server fault for a request that left one field out.
      const rootPath =
        typeof body.rootPath === "string"
          ? body.rootPath.trim()
          : "";

      if (!rootPath) throw clientError("rootPath is required.");

      const plan =
        storageLifecycleManager
          .createPlan({
            rootPath,
            maxFiles:
              body.maxFiles ||
              5000,
          });

      return json(res, 200, {
        ok: true,
        plan,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/lifecycle/protect" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        storageLifecycleManager
          .protectPath(
            body.path
          );

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/lifecycle/unprotect" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        storageLifecycleManager
          .unprotectPath(
            body.path
          );

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // LUKE_AI_STORAGE_SAFE_ARCHIVE_API_V2

  // LUKE_AI_STORAGE_ARCHIVE_RESTORE_API_V2

  if (
    req.url === "/api/storage/restore" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      restore:
        storageArchiveRestoreManager
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/restore/request" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const restore =
        storageArchiveRestoreManager
          .requestRestore({
            archiveId:
              body.archiveId,
            destinationPath:
              body.destinationPath,
            restoreAsNew:
              Boolean(
                body.restoreAsNew
              ),
          });

      return json(res, 200, {
        ok: true,
        restore,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/restore/local" &&
    req.method === "POST"
  ) {
    let body = null;

    try {
      body =
        await readJsonRequestBody(req);

      const restore =
        await storageArchiveRestoreManager
          .restoreLocalArchive({
            restoreId:
              body.restoreId,
            sourceArchivePath:
              body.sourceArchivePath,
          });

      return json(res, 200, {
        ok: true,
        restore,
      });
    } catch (error) {
      if (
        body &&
        body.restoreId
      ) {
        storageArchiveRestoreManager
          .markFailed(
            body.restoreId,
            error
          );
      }

      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/archive" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      archive:
        storageSafeArchiveManager
          .getStatus(),
    });
  }

  if (
    req.url === "/api/storage/archive/request" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const archive =
        await storageSafeArchiveManager
          .requestArchive({
            sourcePath:
              body.sourcePath,
            destinationProviderId:
              body.destinationProviderId ||
              null,
            destinationPath:
              body.destinationPath ||
              null,
            objectKey:
              body.objectKey ||
              null,
            workloadType:
              body.workloadType ||
              null,
          });

      return json(res, 200, {
        ok: true,
        archive,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/archive/sync" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const archive =
        storageSafeArchiveManager
          .syncArchive(
            body.archiveId
          );

      return json(res, 200, {
        ok: true,
        archive,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/archive/cleanup/request" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const request =
        storageSafeArchiveManager
          .requestCleanup(
            body.archiveId
          );

      return json(res, 200, {
        ok: true,
        request,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/archive/cleanup/confirm" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        await storageSafeArchiveManager
          .confirmCleanup(
            body.requestId
          );

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/storage/archive/cleanup/cancel" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const request =
        storageSafeArchiveManager
          .cancelCleanup(
            body.requestId
          );

      return json(res, 200, {
        ok: true,
        request,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/storage/queue
  if (
    req.url === "/api/storage/queue" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      queue:
        unifiedStorageTransferQueue
          .getStatus(),
    });
  }

  // POST /api/storage/queue/enqueue
  if (
    req.url === "/api/storage/queue/enqueue" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const job =
        unifiedStorageTransferQueue
          .enqueue(
            body.job
          );

      return json(res, 200, {
        ok: true,
        job,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/queue/pause
  if (
    req.url === "/api/storage/queue/pause" &&
    req.method === "POST"
  ) {
    return json(res, 200, {
      ok: true,
      result:
        unifiedStorageTransferQueue
          .pause(),
    });
  }

  // POST /api/storage/queue/resume
  if (
    req.url === "/api/storage/queue/resume" &&
    req.method === "POST"
  ) {
    return json(res, 200, {
      ok: true,
      result:
        unifiedStorageTransferQueue
          .resume(),
    });
  }

  // POST /api/storage/queue/cancel
  if (
    req.url === "/api/storage/queue/cancel" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const job =
        unifiedStorageTransferQueue
          .cancel(
            body.jobId
          );

      return json(res, 200, {
        ok: true,
        job,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/queue/retry
  if (
    req.url === "/api/storage/queue/retry" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const job =
        unifiedStorageTransferQueue
          .retry(
            body.jobId
          );

      return json(res, 200, {
        ok: true,
        job,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/storage/providers
  if (
    req.url === "/api/storage/providers" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        storage:
          unifiedStorageProviderCore
            .getStatus(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/providers
  if (
    req.url === "/api/storage/providers" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const provider =
        unifiedStorageProviderCore
          .upsertProvider(
            body.provider
          );

      return json(res, 200, {
        ok: true,
        provider,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/providers/check
  if (
    req.url === "/api/storage/providers/check" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const providerId =
        String(
          body.providerId || ""
        ).trim();

      const result =
        providerId
          ? unifiedStorageProviderCore
              .checkProvider(
                providerId
              )
          : unifiedStorageProviderCore
              .checkAllProviders();

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/providers/select
  if (
    req.url === "/api/storage/providers/select" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        unifiedStorageProviderCore
          .selectProvider({
            capability:
              body.capability ||
              "write",
          });

      return json(res, 200, {
        ok: true,
        result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
          providers:
            error.providers || null,
        }
      );
    }
  }

  // POST /api/work/environment
  if (
    req.url === "/api/work/environment" &&
    req.method === "POST"
  ) {
    try {
      const body = await readJsonRequestBody(req);
      for (const root of body.sourceFolders || []) assertWorkFolderGrant({ projectId: body.projectId, root, grantId: body.folderGrants?.[root] });
      const environment = await inspectWorkEnvironment({
        sourceFolders: body.sourceFolders,
        activeRoot: body.activeRoot,
      });
      return json(res, 200, { ok: true, environment });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/work/file/read (project-confined text preview)
  if (req.url === "/api/work/directory" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const directory = await listWorkDirectory({ root: body.root, directoryPath: body.path });
      return json(res, 200, { ok: true, directory });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/file/read (project-confined text preview)
  if (req.url === "/api/work/file/read" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const file = await readWorkFile({ root: body.root, filePath: body.path });
      return json(res, 200, { ok: true, file });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // ── Chat folder grants ────────────────────────────────────────────────────
  // Normal chat can be given read access to exactly one folder the user picks.
  // The grant lives in memory only (it dies with the app) and every call is
  // checked against it, exactly like a Work project folder.

  if (req.url === "/api/chat/folder/grant" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const granted = grantChatFolder({
        conversationId: body.conversationId,
        root: body.root,
        canWrite: body.canWrite === true,
      });
      return json(res, 200, {
        ok: true,
        grantId: granted.grantId,
        root: granted.root,
        scope: granted.projectId,
        canWrite: granted.canWrite === true,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  if (req.url === "/api/chat/folder/revoke" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      revokeWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        grantId: body.grantId,
      });
      return json(res, 200, { ok: true });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  if (req.url === "/api/chat/folder/tree" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      const directory = await listWorkDirectory({
        root,
        directoryPath: body.path || "",
      });
      if (body.recursive === true) {
        const index = await buildProjectIndex(root);
        const files = [...new Set(index.chunks.map((chunk) => chunk.path))].sort().slice(0, 300);
        return json(res, 200, { ok: true, root, directory, files, filesIndexed: index.filesIndexed });
      }
      return json(res, 200, { ok: true, root, directory });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  if (req.url === "/api/chat/folder/search" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      if (body.refresh === true) await invalidateProjectIndex(root);
      const found = await searchProjectFiles({
        root,
        query: String(body.query || ""),
        limit: Math.max(1, Math.min(8, Number(body.limit) || 5)),
      });
      return json(res, 200, {
        ok: true,
        root,
        filesIndexed: found.filesIndexed,
        filesTruncated: found.filesTruncated === true,
        filesSkippedTooLarge: found.filesSkippedTooLarge ?? 0,
        count: found.count,
        limitReached: found.limitReached,
        // `matches` are the literal `file:line` hits; `results` are the ranked
        // context chunks they came from. The chat agent's search_code tool
        // promises the former, so both are sent and the executor picks matches.
        matches: found.matches,
        results: found.results,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  if (req.url === "/api/chat/folder/file" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      const file = await readWorkFile({ root, filePath: body.path });
      return json(res, 200, { ok: true, root, file });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  // Editing is allowed only when the user ticked "allow editing" for this exact
  // folder, and the write still cannot leave that folder.
  if (req.url === "/api/chat/folder/write" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertChatFolderWrite({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      const result = await writeWorkFile({
        root,
        filePath: body.path,
        content: body.content,
        approvalGranted: true,
        expectedModifiedAt: body.expectedModifiedAt,
      });
      return json(res, 200, { ok: true, root, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }


  // POST /api/chat/folder/terminal — run a bounded command inside an approved
  // chat folder. Reuses the Work terminal runner, which whitelists programs,
  // pins the working directory to the grant, checks every argument stays inside
  // the folder, and asks before anything that changes state. Chat scope is
  // allowed here (the Work endpoints refuse it) because the user approved this
  // folder for the conversation; approval for each command is still required.
  if (req.url === "/api/chat/folder/terminal" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      const result = await runTypedWorkCommand({
        root,
        command: body.command,
        approvalGranted: body.approvalGranted === true,
        timeoutMs: body.timeoutMs,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      if (error && error.requiresApproval) {
        return json(res, 403, { ok: false, requiresApproval: true, preview: error.preview, error: error.message });
      }
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/folder/check/plan — the verification commands detected in
  // the approved chat folder (test/lint/build ids), so the agent knows which
  // commandId values run_check accepts. A pure read: any approved folder,
  // read or writable, may list what it could run.
  if (req.url === "/api/chat/folder/check/plan" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      const plan = await detectProjectCommands(root);
      return json(res, 200, { ok: true, root: plan.root, commands: plan.commands });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/folder/check — run the project's detected test/lint/build
  // command inside the approved chat folder, so the agent can verify its edits.
  if (req.url === "/api/chat/folder/check" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      const result = await runProjectCheck({ root, commandId: body.commandId, timeoutMs: body.timeoutMs });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/folder/patch — targeted edits inside an approved chat folder
  // that was ticked "allow editing". Anchored and verified like Work Mode, and
  // joined to the run's shadow backup so one click undoes the lot.
  if (req.url === "/api/chat/folder/patch" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertChatFolderWrite({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      if (body.runId) {
        await snapshotFile({ root, runId: body.runId, filePath: body.path });
      }
      const result = await applyFilePatch({
        root,
        filePath: body.path,
        edits: body.edits,
        expectedModifiedAt: body.expectedModifiedAt,
        create: body.create === true,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/folder/index/map — shaped directory map of the approved chat
  // folder, so the agent can understand the project without reading every file.
  if (req.url === "/api/chat/folder/index/map" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      const result = await repoMap(body.root, { limit: body.limit });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/folder/index/symbol — where a symbol is defined and used
  if (req.url === "/api/chat/folder/index/symbol" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      const result = await findSymbol(body.root, { name: body.name, limit: body.limit });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/folder/index/outline — one file's skeleton without reading it
  if (req.url === "/api/chat/folder/index/outline" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const root = assertWorkFolderGrant({
        projectId: `chat:${String(body.conversationId || "").trim()}`,
        root: body.root,
        grantId: body.grantId,
      });
      const result = await outlineFile(body.root, body.path);
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/history/append — archive one finished exchange
  if (req.url === "/api/chat/history/append" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const result = await chatHistory.appendExchange({
        conversationId: body.conversationId,
        userText: body.userText,
        assistantText: body.assistantText,
        model: body.model,
        meta: body.meta,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/history/search — read back only the slices that match
  if (req.url === "/api/chat/history/search" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const result = await chatHistory.searchHistory({
        conversationId: body.conversationId,
        query: body.query,
        maxSlices: body.maxSlices,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/history/reference — decide, and fetch in one round trip
  if (req.url === "/api/chat/history/reference" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const reference = chatHistory.pastReference(body.message);
      if (!reference.isReference || !body.conversationId) {
        return json(res, 200, { ok: true, result: { ...reference, slices: [] } });
      }
      const found = await chatHistory.searchHistory({
        conversationId: body.conversationId,
        query: body.message,
        maxSlices: body.maxSlices,
        includeRecent: true,
      });
      return json(res, 200, { ok: true, result: { ...reference, turns: found.turns, slices: found.slices } });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/chat/history/status — how much of this chat is archived
  if (req.url === "/api/chat/history/status" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const result = await chatHistory.status(body.conversationId);
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/search (bounded, project-grant-confined lexical RAG)
  if (req.url === "/api/work/search" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const sources = Array.isArray(body.sources) ? body.sources.slice(0, 20) : [];
      const results = [];
      const indexes = [];
      for (const source of sources) {
        assertWorkFolderGrant({ projectId: body.projectId, root: source.root, grantId: source.grantId });
        if (body.refresh === true) await invalidateProjectIndex(source.root);
        const found = await searchProjectFiles({ root: source.root, query: body.query, limit: body.limit || 8 });
        indexes.push({ root: found.root, filesIndexed: found.filesIndexed, chunksIndexed: found.chunksIndexed, indexedAt: found.indexedAt });
        results.push(...found.results.map((item) => ({ ...item, root: found.root })));
      }
      results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
      return json(res, 200, { ok: true, search: { query: String(body.query || ""), indexes, results: results.slice(0, Math.max(1, Math.min(12, Number(body.limit) || 8))) } });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/file/write (project-confined, approved atomic text save)
  if (req.url === "/api/work/file/write" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      if (body.runId) {
        await snapshotFile({ root: body.root, runId: body.runId, filePath: body.path });
      }
      const result = await writeWorkFile({ root: body.root, filePath: body.path, content: body.content, approvalGranted: body.approvalGranted, expectedModifiedAt: body.expectedModifiedAt });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/review/diff (bounded, read-only file diff)
  if (req.url === "/api/work/review/diff" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await runWorkFileDiff({ root: body.root, filePath: body.path });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/check/plan — which verification commands this project has
  if (req.url === "/api/work/check/plan" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const plan = await detectProjectCommands(body.root);
      return json(res, 200, { ok: true, root: plan.root, commands: plan.commands });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/check/run — one detected command, parsed argv, cwd pinned
  if (req.url === "/api/work/check/run" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await runProjectCheck({ root: body.root, commandId: body.commandId, timeoutMs: body.timeoutMs });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/file/patch — targeted edits, anchored and verified
  if (req.url === "/api/work/file/patch" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      if (body.runId) {
        await snapshotFile({ root: body.root, runId: body.runId, filePath: body.path });
      }
      const result = await applyFilePatch({
        root: body.root,
        filePath: body.path,
        edits: body.edits,
        expectedModifiedAt: body.expectedModifiedAt,
        create: body.create === true,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/index/map — shaped directory map plus entry points
  if (req.url === "/api/work/index/map" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await repoMap(body.root, { limit: body.limit });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/index/outline — one file's skeleton without reading it all
  if (req.url === "/api/work/index/outline" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await outlineFile(body.root, body.path);
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/index/symbol — where a symbol is defined and where it is used
  if (req.url === "/api/work/index/symbol" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await findSymbol(body.root, { name: body.name, limit: body.limit });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/index/search — regex search inside the granted folder
  if (req.url === "/api/work/index/search" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await searchCode(body.root, { pattern: body.pattern, limit: body.limit, extension: body.extension, flags: body.flags });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/run/begin — open a shadow-backed Work run
  if (req.url === "/api/work/run/begin" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await beginRun({ root: body.root, projectId: body.projectId, label: body.label });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/run/review — one diff for everything the run touched
  if (req.url === "/api/work/run/review" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await reviewRun({ root: body.root, runId: body.runId });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/run/revert — put the run's files back
  if (req.url === "/api/work/run/revert" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await revertRun({ root: body.root, runId: body.runId, paths: body.paths });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/run/list — recent runs for this folder
  if (req.url === "/api/work/run/list" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await listRuns(body.root);
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/git/status — read-only git context for the review panel
  if (req.url === "/api/work/git/status" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await gitSummary(body.root);
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/status — how Work can reach GitHub (never returns a secret)
  if (req.url === "/api/work/github/status" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      const result = await workGithub.authStatus();
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/token — store or forget a personal access token
  if (req.url === "/api/work/github/token" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = body.clear
        ? await workGithub.clearToken()
        : await workGithub.storeToken(body.token);
      return json(res, 200, { ok: true, result: { ...result, status: await workGithub.authStatus() } });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/repos — repositories the signed-in account can see
  if (req.url === "/api/work/github/repos" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await workGithub.listRepos({ limit: body.limit });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/issues — read-only context for a repository
  if (req.url === "/api/work/github/issues" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await workGithub.listIssues({ repo: body.repo, limit: body.limit, state: body.state });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/pull-requests — open pull requests for a repository
  if (req.url === "/api/work/github/pull-requests" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await workGithub.listPullRequests({ repo: body.repo, limit: body.limit, state: body.state });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/repository — the local clone inside the Work folder
  if (req.url === "/api/work/github/repository" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await workGithub.repositoryState(body.root);
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/clone — always lands inside the granted folder
  if (req.url === "/api/work/github/clone" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await workGithub.cloneRepo({
        root: body.root,
        repo: body.repo,
        directory: body.directory,
        approvalGranted: body.approvalGranted === true,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      if (error && error.requiresApproval) {
        return json(res, 403, { ok: false, requiresApproval: true, preview: error.preview, error: error.message });
      }
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/branch — create and check out a branch
  if (req.url === "/api/work/github/branch" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await workGithub.createBranch({
        root: body.root,
        name: body.name,
        approvalGranted: body.approvalGranted === true,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      if (error && error.requiresApproval) {
        return json(res, 403, { ok: false, requiresApproval: true, preview: error.preview, error: error.message });
      }
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/commit — stage everything and commit with a message
  if (req.url === "/api/work/github/commit" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await workGithub.commitAll({
        root: body.root,
        message: body.message,
        approvalGranted: body.approvalGranted === true,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      if (error && error.requiresApproval) {
        return json(res, 403, { ok: false, requiresApproval: true, preview: error.preview, error: error.message });
      }
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/push — the first thing that leaves the machine
  if (req.url === "/api/work/github/push" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await workGithub.push({
        root: body.root,
        branch: body.branch,
        approvalGranted: body.approvalGranted === true,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      if (error && error.requiresApproval) {
        return json(res, 403, { ok: false, requiresApproval: true, preview: error.preview, error: error.message });
      }
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/github/pull-request — open one against the base branch
  if (req.url === "/api/work/github/pull-request" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await workGithub.openPullRequest({
        root: body.root,
        title: body.title,
        body: body.body,
        base: body.base,
        approvalGranted: body.approvalGranted === true,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      if (error && error.requiresApproval) {
        return json(res, 403, { ok: false, requiresApproval: true, preview: error.preview, error: error.message });
      }
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/readiness — why Work can or cannot do something right now
  if (req.url === "/api/work/readiness" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const projectId = String(body.projectId || "").trim();
      const roots = Array.isArray(body.sourceFolders) ? body.sourceFolders.filter((entry) => typeof entry === "string" && entry).slice(0, 20) : [];
      const folders = [];
      for (const rootValue of roots) {
        let canonical = null;
        let exists = false;
        try {
          canonical = await canonicaliseRoot(rootValue);
          exists = true;
        } catch {
          canonical = null;
        }
        let granted = false;
        try {
          assertWorkFolderGrant({ projectId, root: rootValue, grantId: body.folderGrants?.[rootValue] });
          granted = true;
        } catch {}
        folders.push({ root: canonical || rootValue, exists, granted });
      }
      const ready = folders.filter((folder) => folder.exists && folder.granted);
      return json(res, 200, {
        ok: true,
        result: {
          projectId: projectId || null,
          folders,
          readyCount: ready.length,
          missingGrantCount: folders.filter((folder) => folder.exists && !folder.granted).length,
          missingFolderCount: folders.filter((folder) => !folder.exists).length,
          activeRoot: body.activeRoot && ready.some((folder) => folder.root === body.activeRoot) ? body.activeRoot : (ready[0]?.root || null),
          tools: {
            terminal: ready.length > 0,
            tools: ready.length > 0,
            repositoryIndex: ready.length > 0,
            checks: ready.length > 0,
          },
          hint:
            folders.length === 0
              ? "This Work project has no source folder yet, so every Work panel is empty. Add the folder you want Work to use in Edit project."
              : ready.length === 0 && folders.some((folder) => folder.exists)
                ? "The folder is there but this session has not been granted access to it. Grant it once and every panel starts working."
                : ready.length === 0
                  ? "That folder could not be opened on this computer. Re-attach it in Edit project."
                  : null,
        },
      });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/command (fixed read-only command palette)
  if (req.url === "/api/work/command" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await runReadOnlyWorkCommand({ root: body.root, commandId: body.commandId });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/terminal (typed, parsed, read-only; never invokes a shell)
  if (req.url === "/api/work/terminal/session" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const session = await getWorkTerminalSession({ root: body.root });
      return json(res, 200, { ok: true, session });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/terminal (parsed, never a shell; approved before it changes anything)
  if (req.url === "/api/work/terminal" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await runTypedWorkCommand({
        root: body.root,
        command: body.command,
        approvalGranted: body.approvalGranted === true,
        timeoutMs: body.timeoutMs,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      // A command that can change something answers with what it wants to run,
      // so the terminal can ask before it happens.
      if (error && error.requiresApproval) {
        return json(res, 403, { ok: false, requiresApproval: true, preview: error.preview, error: error.message });
      }
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/script/run (a pasted script, written into the granted
  // folder, run by one interpreter with no shell, and removed afterwards)
  if (req.url === "/api/work/script/run" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await runWorkScript({
        root: body.root,
        code: body.code,
        interpreter: body.interpreter,
        // The terminal asks before it sends this: a script runs with the
        // user's access, which reaches further than the granted folder.
        approvalGranted: body.approvalGranted === true,
        timeoutMs: body.timeoutMs,
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      if (error && error.requiresApproval) {
        return json(res, 403, { ok: false, requiresApproval: true, preview: error.preview, error: error.message });
      }
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // POST /api/work/open (whitelisted external targets)
  if (req.url === "/api/work/open" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      // Opening an app on a folder is a Work-only action, so a folder that was
      // approved for reading in chat cannot be replayed here.
      assertNotChatScope(body.projectId);
      assertWorkFolderGrant({ projectId: body.projectId, root: body.root, grantId: body.grantId });
      const result = await openWorkTarget({ root: body.root, target: body.target, url: body.url, approvalGranted: body.approvalGranted });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // GET /api/storage/settings
  if (
    req.url === "/api/storage/settings" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        policy:
          storageDestinationManager
            .getPolicy(),
        storage:
          storageDestinationManager
            .getStatus(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // PUT /api/storage/settings
  if (
    req.url === "/api/storage/settings" &&
    req.method === "PUT"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const policy =
        storageDestinationManager
          .updatePolicy(
            body.policy
          );

      return json(res, 200, {
        ok: true,
        policy,
        storage:
          storageDestinationManager
            .getStatus(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/choose-folder
  if (
    req.url === "/api/storage/choose-folder" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        await chooseStorageFolder({
          prompt:
            body.prompt ||
            "Choose a storage folder for LUKE AI STUDIO",
          defaultLocation:
            body.defaultLocation ||
            null,
        });

      const workGrant = body.purpose === "work-project-source"
        ? grantWorkFolder({ projectId: body.projectId, root: result.selectedPath })
        : null;

      return json(res, 200, {
        ok: true,
        ...result,
        ...(workGrant ? { selectedPath: workGrant.root, grantId: workGrant.grantId } : {}),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          cancelled:
            error.cancelled ===
            true,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/storage/locations — where each heavy folder actually lives.
  // Read-only: the choice is applied by the launcher on the next restart, so a
  // request here can never move data while the server is using it.
  // GET /api/model-library/feed?category=image|text|speech|tts
  //
  // The live half of the AI Library. Returns raw Hugging Face records; the client
  // maps them with the same rules the bundled library uses, so a category whose
  // records are all unloadable simply yields no live group and the bundled list
  // stays on screen. `ok: false` with a reason is a normal answer here — an offline
  // machine is not a broken one.
  if (req.url.startsWith("/api/model-library/feed") && req.method === "GET") {
    const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const category = String(parsed.searchParams.get("category") || "image").toLowerCase();
    if (!libraryFeedCategoryConfig(category)) {
      return json(res, 400, {
        ok: false,
        error: `Unknown model category "${category}". Expected image, text, speech or tts.`,
      });
    }
    try {
      const records = await fetchLibraryFeed(category);
      return json(res, 200, {
        ok: true,
        category,
        source: "huggingface",
        count: records.length,
        // Six hours: the library does not need to be newer than the day, and this
        // is what keeps opening the tab off the network.
        cachedForMs: LIBRARY_FEED_TTL_MS,
        models: records,
      });
    } catch (error) {
      return json(res, 200, {
        ok: false,
        category,
        models: [],
        error:
          `Could not reach Hugging Face: ${error?.message || String(error)}. ` +
          "The bundled model list is still available.",
      });
    }
  }

  if (req.url === "/api/storage/locations" && req.method === "GET") {
    try {
      return json(res, 200, {
        ok: true,
        platform: storageLocations.platform(),
        layoutFile: path.relative(ROOT, storageLocations.layoutFile()),
        folders: storageLocations.list(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/storage/locations — choose (or reset) one folder.
  // { folder: "llm-models", target: "/Volumes/SSD/LUKE/llm-models" }
  // { folder: "llm-models", target: null } puts it back in the checkout.
  if (req.url === "/api/storage/locations" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const id = String(body.folder || "").trim();
      const result = body.target === null || body.target === ""
        ? storageLocations.resetTarget(id)
        : storageLocations.setTarget(id, body.target);
      return json(res, 200, {
        ...result,
        folders: storageLocations.list(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/work/folder/restore
  // Grants are session state, so they are gone after a restart while the
  // project still lists the folders the user chose. This re-grants exactly the
  // folders the project already saved — never a folder that is not in it.
  if (req.url === "/api/work/folder/restore" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const projectId = String(body.projectId || "").trim();
      if (!projectId) {
        return json(res, 400, { ok: false, error: "A Work project is required." });
      }
      const remote = String(req.socket?.remoteAddress || "");
      const fromThisComputer = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      if (!fromThisComputer) {
        return json(res, 403, { ok: false, error: "Folder access can only be restored from this computer." });
      }
      const roots = Array.isArray(body.roots) ? body.roots.slice(0, 20) : [];
      const grants = {};
      const failed = [];
      const restored = [];
      for (const root of roots) {
        try {
          const granted = grantWorkFolder({ projectId, root });
          grants[String(root)] = granted.grantId;
          grants[granted.root] = granted.grantId;
          restored.push(granted.root);
        } catch (error) {
          failed.push({ root: String(root), error: error.message || String(error) });
        }
      }
      if (restored.length > 0) {
        console.log(`  [work] restored folder access for this session (${projectId}): ${restored.join(", ")}`);
      }
      if (failed.length > 0) {
        console.warn(`  [work] ${failed.length} saved folder(s) could not be granted — open Edit project to pick them again.`);
        // Name each root and its reason: with only a count the user cannot tell
        // which project folder lost access (and why) from the console.
        for (const item of failed) {
          console.warn(`  [work]   · ${item.root} — ${item.error}`);
        }
      }
      return json(res, 200, { ok: true, grants, failed });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  if (req.url === "/api/work/folder/revoke" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      revokeWorkFolderGrant({ projectId: body.projectId, grantId: body.grantId });
      return json(res, 200, { ok: true });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // GET /api/storage/status
  if (
    req.url === "/api/storage/status" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        storage:
          storageDestinationManager
            .getStatus(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/resolve
  if (
    req.url === "/api/storage/resolve" &&
    req.method === "POST"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        storage:
          storageDestinationManager
            .resolveActiveDestination(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/transfer
  if (
    req.url === "/api/storage/transfer" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const sourcePath =
        String(
          body.sourcePath || ""
        ).trim();

      if (!sourcePath) {
        return json(res, 400, {
          ok: false,
          error:
            "sourcePath is required",
        });
      }

      const result =
        await storageDestinationManager
          .transferLocalFile({
            sourcePath,
            relativePath:
              body.relativePath ||
              null,
          });

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/confirm-local-deletion
  if (
    req.url === "/api/storage/confirm-local-deletion" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const confirmationId =
        String(
          body.confirmationId || ""
        ).trim();

      if (!confirmationId) {
        return json(res, 400, {
          ok: false,
          error:
            "confirmationId is required",
        });
      }

      const result =
        await storageDestinationManager
          .confirmLocalDeletion({
            confirmationId,
          });

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/storage/cancel-local-deletion
  if (
    req.url === "/api/storage/cancel-local-deletion" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const confirmationId =
        String(
          body.confirmationId || ""
        ).trim();

      if (!confirmationId) {
        return json(res, 400, {
          ok: false,
          error:
            "confirmationId is required",
        });
      }

      const result =
        storageDestinationManager
          .cancelLocalDeletion({
            confirmationId,
          });

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/text-runtime/install-preflight
  if (
    req.url === "/api/text-runtime/install-preflight" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const runtimeType =
        String(
          body.runtimeType || ""
        ).trim();

      if (!runtimeType) {
        return json(res, 400, {
          ok: false,
          error:
            "runtimeType is required",
        });
      }

      const preflight =
        runtimeInstallQueue
          .getDiskPreflight(
            runtimeType
          );

      return json(
        res,
        preflight.allowed
          ? 200
          : 409,
        {
          ok:
            preflight.allowed,
          preflight,
          error:
            preflight.allowed
              ? null
              : "Insufficient disk space.",
        }
      );
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
          preflight:
            error.preflight || null,
        }
      );
    }
  }

  // GET /api/text-runtime/install-queue
  if (
    req.url === "/api/text-runtime/install-queue" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        queue:
          runtimeInstallQueue.getSnapshot(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/install
  if (
    req.url === "/api/text-runtime/install" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const runtimeType =
        String(
          body.runtimeType || ""
        ).trim();

      if (!runtimeType) {
        return json(res, 400, {
          ok: false,
          error:
            "runtimeType is required",
        });
      }

      const detection =
        await detectTextRuntimes();

      const selected =
        detection.detections.find(
          (runtime) =>
            runtime.runtimeType ===
            runtimeType
        );

      if (selected?.installed === true) {
        return json(res, 409, {
          ok: false,
          error:
            `${runtimeType} is already installed.`,
        });
      }

      const job =
        runtimeInstallQueue.enqueue(
          runtimeType
        );

      return json(res, 202, {
        ok: true,
        job,
        queue:
          runtimeInstallQueue.getSnapshot(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/text-runtime/install-cancel
  if (
    req.url === "/api/text-runtime/install-cancel" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const jobId =
        String(
          body.jobId || ""
        ).trim();

      if (!jobId) {
        return json(res, 400, {
          ok: false,
          error:
            "jobId is required",
        });
      }

      const job =
        runtimeInstallQueue.cancel(
          jobId
        );

      return json(res, 200, {
        ok: true,
        job,
        queue:
          runtimeInstallQueue.getSnapshot(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/text-runtime/install-clear
  if (
    req.url === "/api/text-runtime/install-clear" &&
    req.method === "POST"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        queue:
          runtimeInstallQueue.clearCompleted(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // GET /api/text-runtime/detect
  if (
    req.url === "/api/text-runtime/detect" &&
    req.method === "GET"
  ) {
    try {
      const detection =
        await detectTextRuntimes();

      return json(res, 200, {
        ok: true,
        ...detection,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/configure-detected
  if (
    req.url === "/api/text-runtime/configure-detected" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const runtimeType =
        String(
          body.runtimeType || ""
        ).trim();

      const supportedTypes =
        new Set([
          "ollama",
          "llama.cpp",
          "mlx",
        ]);

      if (
        !supportedTypes.has(
          runtimeType
        )
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "Unsupported runtime type.",
        });
      }

      const detection =
        await detectTextRuntimes();

      const selected =
        detection.detections.find(
          (runtime) =>
            runtime.runtimeType ===
            runtimeType
        );

      if (
        !selected ||
        selected.installed !== true
      ) {
        return json(res, 409, {
          ok: false,
          error:
            `${runtimeType} was not detected on this computer.`,
        });
      }

      const preset =
        createTextRuntimePreset(
          runtimeType,
          selected.executable
        );

      const currentPolicy =
        readJsonFileStrict(
          runtimeSupervisorPolicyPath,
          "Runtime supervisor policy"
        );

      const nextPolicy =
        normalizeRuntimeSupervisorPolicy({
          ...currentPolicy,
          runtime: {
            ...(currentPolicy.runtime || {}),
            command:
              preset.command,
            arguments:
              preset.arguments,
            workingDirectory:
              preset.workingDirectory,
            healthUrl:
              preset.healthUrl,
            environment:
              preset.environment || {},
          },
        });

      writeRuntimeSupervisorPolicy(
        nextPolicy
      );

      textRuntimeSupervisor
        .reloadPolicy?.();

      return json(res, 200, {
        ok: true,
        runtimeType,
        detection:
          selected,
        preset,
        policy:
          nextPolicy,
        supervisor:
          textRuntimeSupervisor
            .getStatus(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/text-runtime/supervisor/settings
  if (
    req.url === "/api/text-runtime/supervisor/settings" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        policy:
          readJsonFileStrict(
            runtimeSupervisorPolicyPath,
            "Runtime supervisor policy"
          ),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // PUT /api/text-runtime/supervisor/settings
  if (
    req.url === "/api/text-runtime/supervisor/settings" &&
    req.method === "PUT"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const policy =
        normalizeRuntimeSupervisorPolicy(
          body.policy
        );

      writeRuntimeSupervisorPolicy(
        policy
      );

      textRuntimeSupervisor
        .reloadPolicy?.();

      return json(res, 200, {
        ok: true,
        policy,
        supervisor:
          textRuntimeSupervisor.getStatus(),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    req.url === "/api/text-runtime/supervisor/status" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        supervisor:
          textRuntimeSupervisor.getStatus(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  if (
    req.url === "/api/text-runtime/supervisor/start" &&
    req.method === "POST"
  ) {
    try {
      const supervisor =
        await textRuntimeSupervisor
          .startRuntime({
            reason: "api-request",
          });

      return json(res, 200, {
        ok: true,
        supervisor,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  if (
    req.url === "/api/text-runtime/supervisor/stop" &&
    req.method === "POST"
  ) {
    try {
      const supervisor =
        await textRuntimeSupervisor
          .stopRuntime({
            reason: "api-request",
          });

      return json(res, 200, {
        ok: true,
        supervisor,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  if (
    req.url === "/api/text-runtime/supervisor/restart" &&
    req.method === "POST"
  ) {
    try {
      const supervisor =
        await textRuntimeSupervisor
          .restartRuntime({
            reason: "api-request",
          });

      return json(res, 200, {
        ok: true,
        supervisor,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  if (
    req.url === "/api/text-runtime/supervisor/reset" &&
    req.method === "POST"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        supervisor:
          textRuntimeSupervisor.resetSupervisor(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }


  // CORS preflight. Where cross-origin is not allowed this still answers, but
  // without the headers, so the browser blocks the request that follows.
  if (req.method === "OPTIONS") {
    if (crossOriginAllowed) {
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET,POST" });
    } else {
      res.writeHead(204);
    }
    res.end(); return;
  }

  // LUKE_AI_EXTERNAL_GATEWAY_V1 — let LM Studio, Ollama, Claude Code or any
  // OpenAI-compatible client point its base URL at http://<this machine>:1420/v1
  // and borrow LUKE's free-only chain. Declared before the /v1/ proxy so it is
  // not mistaken for an image-backend compatibility call.
  if (req.url === "/v1/chat/completions" && req.method === "POST") {
    const gatewayPolicy = onlineSurfaces.policy();

    if (!gatewayPolicy.gatewayEnabled) {
      return json(res, 503, {
        ok: false,
        error: "The external gateway is switched off in Settings > Online surfaces.",
      });
    }

    let gatewayBody = {};
    try {
      gatewayBody = await readJsonRequestBody(req);
    } catch (error) {
      return json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }

    const gatewayMessages = Array.isArray(gatewayBody.messages) ? gatewayBody.messages : [];
    const gatewayDecision = onlineSurfaces.cloudDecision("work");
    let answer = { content: "", model: "", providerId: null };

    if (gatewayDecision.allowed) {
      const result = await remoteTextProvider.streamRemoteChain({
        messages: gatewayMessages,
        temperature: gatewayBody.temperature,
        topP: gatewayBody.top_p,
        maxTokens: gatewayBody.max_tokens,
        policy: gatewayPolicy,
        onEgress: (entry) => egressLedger.record(entry),
      });
      answer = { content: result.content, model: result.model, providerId: result.providerId };
    } else {
      egressLedger.record({
        surface: "external-gateway",
        provider: "",
        url: "",
        method: "POST",
        bytes: 0,
        decision: "blocked",
        reason: gatewayDecision.reason,
      });
    }

    if (!answer.content) {
      return json(res, 503, {
        ok: false,
        error: "No free cloud provider answered. Connect one in Settings > Cloud brain, or load a local GGUF model and use /api/llm/chat.",
      });
    }

    const completionId = `chatcmpl-luke-${Date.now().toString(36)}`;
    const modelName = answer.model || "luke-free-chain";

    if (gatewayBody.stream === true) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", model: modelName, choices: [{ index: 0, delta: { role: "assistant", content: answer.content }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", model: modelName, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    return json(res, 200, {
      id: completionId,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: modelName,
      choices: [{ index: 0, message: { role: "assistant", content: answer.content }, finish_reason: "stop" }],
      luke: { provider: answer.providerId, noPay: onlineSurfaces.NO_PAY },
    });
  }

  if ((req.url.startsWith("/v1/") || req.url.startsWith("/sdapi/")) && ["GET", "POST"].includes(req.method)) {
    return proxyImageBackendRequest(req, res);
  }
  // ── Management API ────────────────────────────────────────────────────────
  // GET /api/health
  // POST /api/runtime/install/jobs/:jobId/start
  const runtimeInstallStartMatch =
    req.url.match(
      /^\/api\/runtime\/install\/jobs\/([^/?]+)\/start$/
    );

  if (
    runtimeInstallStartMatch &&
    req.method === "POST"
  ) {
    try {
      const jobId = decodeURIComponent(
        runtimeInstallStartMatch[1]
      );

      const job = getRuntimeInstallJob(jobId);

      if (!job) {
        return json(res, 404, {
          ok: false,
          error: "Runtime install job not found",
        });
      }

      if (job.state !== "queued") {
        return json(res, 409, {
          ok: false,
          error:
            "Only queued runtime jobs can start",
        });
      }

      const body = await readJsonRequestBody(req);

      startRuntimeInstallJob(
        jobId,
        {
          url:
            typeof body.url === "string"
              ? body.url
              : undefined,
          sha256:
            typeof body.sha256 === "string"
              ? body.sha256
              : undefined,
          filename:
            typeof body.filename === "string"
              ? body.filename
              : undefined,
        }
      );

      return json(res, 202, {
        ok: true,
        jobId,
        state: "queued",
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/runtime/install/jobs
  if (
    req.url === "/api/runtime/install/jobs" &&
    req.method === "GET"
  ) {
    return json(res, 200, {
      ok: true,
      jobs: listRuntimeInstallJobs(),
    });
  }

  // POST /api/runtime/install/jobs
  if (
    req.url === "/api/runtime/install/jobs" &&
    req.method === "POST"
  ) {
    try {
      const body = await readJsonRequestBody(req);

      if (
        typeof body.dependencyId !== "string" ||
        !body.dependencyId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error: "dependencyId is required",
        });
      }

      const job = createRuntimeInstallJob(
        body.dependencyId.trim(),
        typeof body.downloadDirectory === "string"
          ? body.downloadDirectory.trim()
          : undefined
      );

      return json(res, 201, {
        ok: true,
        job,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  const runtimeInstallJobMatch =
    req.url.match(
      /^\/api\/runtime\/install\/jobs\/([^/?]+)$/
    );

  // GET /api/runtime/install/jobs/:jobId
  if (
    runtimeInstallJobMatch &&
    req.method === "GET"
  ) {
    const job = getRuntimeInstallJob(
      decodeURIComponent(
        runtimeInstallJobMatch[1]
      )
    );

    if (!job) {
      return json(res, 404, {
        ok: false,
        error: "Runtime install job not found",
      });
    }

    return json(res, 200, {
      ok: true,
      job,
    });
  }

  // PATCH /api/runtime/install/jobs/:jobId
  if (
    runtimeInstallJobMatch &&
    req.method === "PATCH"
  ) {
    try {
      const body = await readJsonRequestBody(req);

      const job = updateRuntimeInstallJob(
        decodeURIComponent(
          runtimeInstallJobMatch[1]
        ),
        typeof body.state === "string"
          ? body.state
          : undefined,
        body.progress
      );

      return json(res, 200, {
        ok: true,
        job,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/runtime/install/jobs/:jobId/cancel
  const runtimeInstallCancelMatch =
    req.url.match(
      /^\/api\/runtime\/install\/jobs\/([^/?]+)\/cancel$/
    );

  if (
    runtimeInstallCancelMatch &&
    req.method === "POST"
  ) {
    try {
      const jobId = decodeURIComponent(
        runtimeInstallCancelMatch[1]
      );

      const activeWorkerCancelled =
        cancelRuntimeInstallWorker(jobId);

      const currentJob =
        getRuntimeInstallJob(jobId);

      if (!currentJob) {
        return json(res, 404, {
          ok: false,
          error: "Runtime install job not found",
        });
      }

      const job =
        currentJob.state === "queued"
          ? updateRuntimeInstallJob(
              jobId,
              "cancelled"
            )
          : currentJob;

      if (
        !activeWorkerCancelled &&
        job.state !== "cancelled"
      ) {
        return json(res, 409, {
          ok: false,
          error:
            "Runtime install job is not cancellable",
        });
      }

      return json(res, 200, {
        ok: true,
        job,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/runtime/storage/usage
  if (
    req.url === "/api/runtime/storage/usage" &&
    req.method === "GET"
  ) {
    try {
      return json(
        res,
        200,
        buildRuntimeStorageUsage()
      );
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/runtime/storage/cleanup
  if (
    req.url === "/api/runtime/storage/cleanup" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.categoryId !== "string" ||
        !body.categoryId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error: "categoryId is required",
        });
      }

      const result =
        cleanupRuntimeStorageCategory(
          body.categoryId.trim(),
          {
            dryRun: body.dryRun !== false,
          }
        );

      return json(
        res,
        result.ok ? 200 : 500,
        result
      );
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/runtime/storage
  if (
    req.url === "/api/runtime/storage" &&
    req.method === "GET"
  ) {
    try {
      return json(
        res,
        200,
        resolveRuntimeStorageDirectory({
          create: false,
          createFallback: true,
        })
      );
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/runtime/storage/resolve
  if (
    req.url === "/api/runtime/storage/resolve" &&
    req.method === "POST"
  ) {
    try {
      const storage =
        resolveRuntimeStorageDirectory({
          create: true,
          createFallback: true,
        });

      return json(
        res,
        storage.ok ? 200 : 503,
        storage
      );
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-models/download-queue/start
  if (
    req.url === "/api/text-models/download-queue/start" &&
    req.method === "POST"
  ) {
    startTextModelQueueWorker();

    return json(res, 202, {
      ok: true,
      message:
        "เริ่มประมวลผลคิวดาวน์โหลดแล้ว",
    });
  }

  const textModelQueueActionMatch =
    req.url.match(
      /^\/api\/text-models\/download-queue\/([^/?]+)\/(pause|resume|cancel|skip|move)$/
    );

  if (
    textModelQueueActionMatch &&
    req.method === "POST"
  ) {
    try {
      const itemId =
        decodeURIComponent(
          textModelQueueActionMatch[1]
        );

      const action =
        textModelQueueActionMatch[2];

      const body =
        action === "move"
          ? await readJsonRequestBody(req)
          : {};

      let item;

      if (action === "pause") {
        item =
          pauseTextModelQueueItem(itemId);
      } else if (action === "resume") {
        item =
          resumeTextModelQueueItem(itemId);
      } else if (action === "cancel") {
        item =
          cancelTextModelQueueItem(itemId);
      } else if (action === "skip") {
        item =
          skipTextModelQueueItem(itemId);
      } else {
        item =
          moveTextModelQueueItem(
            itemId,
            body.direction
          );
      }

      return json(res, 200, {
        ok: true,
        item,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/text-models/installed
  if (
    req.url === "/api/text-models/installed" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        registry:
          readInstalledTextModels(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // GET /api/text-models/updates
  if (
    req.url === "/api/text-models/updates" &&
    req.method === "GET"
  ) {
    try {
      return json(
        res,
        200,
        buildTextModelUpdateStatus()
      );
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // LUKE_AI_TEXT_MODEL_STATIC_UPDATE_ENDPOINT_V1
  // POST /api/text-models/update
  if (
    req.url === "/api/text-models/update" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.modelId !== "string" ||
        !body.modelId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error: "modelId is required",
        });
      }

      const modelId =
        body.modelId.trim();

      const updateStatus =
        getTextModelUpdateStatus(
          modelId
        );

      if (!updateStatus) {
        return json(res, 404, {
          ok: false,
          error:
            "Text model was not found.",
        });
      }

      if (!updateStatus.installed) {
        return json(res, 409, {
          ok: false,
          error:
            "Model is not installed. Use Download instead.",
        });
      }

      if (!updateStatus.updateAvailable) {
        return json(res, 409, {
          ok: false,
          error:
            "This model is already up to date.",
        });
      }

      const item =
        await enqueueTextModel(
          modelId,
          updateStatus.recommendedVariant
        );

      updateTextModelQueueItem(
        item.id,
        {
          operation: "update",
          previousVersion:
            updateStatus.installedVersion,
        }
      );

      return json(res, 202, {
        ok: true,
        item:
          getTextModelQueueItem(item.id),
        message:
          "เพิ่มการอัปเดตโมเดลลงคิวแล้ว",
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  const textModelUpdateMatch =
    req.url.match(
      /^\/api\/text-models\/([^/?]+)\/update$/
    );

  if (
    textModelUpdateMatch &&
    req.method === "POST"
  ) {
    try {
      const modelId =
        decodeURIComponent(
          textModelUpdateMatch[1]
        );

      const updateStatus =
        getTextModelUpdateStatus(
          modelId
        );

      if (!updateStatus) {
        return json(res, 404, {
          ok: false,
          error:
            "Text model was not found.",
        });
      }

      if (!updateStatus.installed) {
        return json(res, 409, {
          ok: false,
          error:
            "Model is not installed. Use Download instead.",
        });
      }

      if (!updateStatus.updateAvailable) {
        return json(res, 409, {
          ok: false,
          error:
            "This model is already up to date.",
        });
      }

      const item =
        await enqueueTextModel(
          modelId,
          updateStatus.recommendedVariant
        );

      item.operation = "update";
      item.previousVersion =
        updateStatus.installedVersion;

      updateTextModelQueueItem(
        item.id,
        {
          operation: "update",
          previousVersion:
            updateStatus.installedVersion,
        }
      );

      return json(res, 202, {
        ok: true,
        item:
          getTextModelQueueItem(item.id),
        message:
          "เพิ่มการอัปเดตโมเดลลงคิวแล้ว",
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/text-models/hardware
  if (
    req.url === "/api/text-models/hardware" &&
    req.method === "GET"
  ) {
    try {
      return json(
        res,
        200,
        buildTextModelHardwareCompatibility()
      );
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/model-router/route
  if (
    req.url === "/api/text-runtime/model-router/route" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const conversationId =
        String(
          body.conversationId || ""
        ).trim() ||
        null;

      const prompt =
        String(
          body.prompt ||
          (
            conversationId
              ? getConversationLatestUserPrompt(
                  conversationId
                )
              : ""
          ) ||
          ""
        ).trim();

      const result =
        routeTextModel({
          prompt,
          conversationId,
          excludedModelIds:
            body.excludedModelIds,
        });

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/text-runtime/model-router/policy
  if (
    req.url === "/api/text-runtime/model-router/policy" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        policy:
          readAutomaticModelRouterPolicy(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-chat/feedback
  if (
    req.url === "/api/text-chat/feedback" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const result =
        recordTextModelFeedback({
          conversationId:
            String(
              body.conversationId || ""
            ).trim(),
          messageId:
            String(
              body.messageId || ""
            ).trim(),
          feedbackType:
            String(
              body.feedbackType || ""
            ).trim(),
        });

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/text-chat/feedback/summary
  if (
    req.url === "/api/text-chat/feedback/summary" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        ...getTextModelFeedbackSummary(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/judge-synthesis
  if (
    req.url === "/api/text-runtime/judge-synthesis" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      await streamAiJudgeSynthesis(
        body.conversationId.trim(),
        res,
        {
          judgeModelId:
            body.judgeModelId ||
            null,
          response_format:
            body.response_format,
          responseFormat:
            body.responseFormat,
        }
      );

      return;
    } catch (error) {
      if (!res.headersSent) {
        return json(
          res,
          error.statusCode || 500,
          {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : String(error),
          }
        );
      }

      writeTextGenerationEvent(
        res,
        "error",
        {
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );

      res.end();
      return;
    }
  }

  // POST /api/text-runtime/judge-synthesis/stop
  if (
    req.url === "/api/text-runtime/judge-synthesis/stop" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      return json(res, 200, {
        ok: true,
        ...stopAiJudgeSynthesis(
          body.conversationId.trim()
        ),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // GET /api/text-runtime/models/available
  if (
    req.url === "/api/text-runtime/models/available" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        maximumSelection:
          Number(
            readMultiModelPolicy()
              .selection
              ?.maximumModels
          ) || 3,
        models:
          getInstalledTextModelsForSelection(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/multi-generate-stream
  if (
    req.url === "/api/text-runtime/multi-generate-stream" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      await streamMultiModelGeneration(
        body.conversationId.trim(),
        body.modelIds,
        res,
        {
          response_format:
            body.response_format,
          responseFormat:
            body.responseFormat,
        }
      );

      return;
    } catch (error) {
      if (!res.headersSent) {
        return json(
          res,
          error.statusCode || 500,
          {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : String(error),
          }
        );
      }

      writeTextGenerationEvent(
        res,
        "error",
        {
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );

      res.end();
      return;
    }
  }

  // POST /api/text-runtime/multi-generation/stop
  if (
    req.url === "/api/text-runtime/multi-generation/stop" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      return json(res, 200, {
        ok: true,
        ...stopMultiModelGeneration(
          body.conversationId.trim()
        ),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // GET /api/text-runtime/model-health
  if (
    req.url === "/api/text-runtime/model-health" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        ...getModelHealthSummary(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/model-health/reset
  if (
    req.url === "/api/text-runtime/model-health/reset" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const modelId =
        String(
          body.modelId || ""
        ).trim();

      if (!modelId) {
        return json(res, 400, {
          ok: false,
          error:
            "modelId is required",
        });
      }

      return json(res, 200, {
        ok: true,
        model:
          resetModelCircuit(
            modelId
          ),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/generate-with-recovery
  if (
    req.url === "/api/text-runtime/generate-with-recovery" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      await generateWithRuntimeRecovery(
        body.conversationId.trim(),
        res,
        {
          requestedModelId:
            body.modelId ||
            null,
          temperature:
            body.temperature,
          topP:
            body.topP,
          maxTokens:
            body.maxTokens,
          response_format:
            body.response_format,
          responseFormat:
            body.responseFormat,
        }
      );

      return;
    } catch (error) {
      if (!res.headersSent) {
        return json(
          res,
          error.statusCode || 500,
          {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : String(error),
          }
        );
      }

      writeTextGenerationEvent(
        res,
        "error",
        {
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );

      res.end();
      return;
    }
  }

  // POST /api/text-runtime/remote-provider/status — is a cloud brain connected?
  if (
    req.url ===
      "/api/text-runtime/remote-provider/status" &&
    req.method === "POST"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        provider: await remoteTextProvider.providerStatus(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/text-runtime/remote-provider/model — which model to call, and
  // whether the local model is still the last link when the chain is spent.
  if (
    req.url === "/api/text-runtime/remote-provider/model" &&
    req.method === "POST"
  ) {
    try {
      const body = await readJsonRequestBody(req);

      if (body.localFallback !== undefined) {
        const config = await remoteTextProvider.readConfig();

        config.useLocalFallback = body.localFallback !== false;

        await remoteTextProvider.writeConfig({
          ...config,
          savedAt: new Date().toISOString(),
        });
      }

      if (body.providerId && body.model !== undefined) {
        await remoteTextProvider.setModel(body.providerId, body.model);
      }

      return json(res, 200, {
        ok: true,
        provider: await remoteTextProvider.providerStatus(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/text-runtime/remote-provider/models — the names a provider
  // actually serves, read off the provider rather than out of this file.
  if (
    req.url === "/api/text-runtime/remote-provider/models" &&
    req.method === "POST"
  ) {
    try {
      const body = await readJsonRequestBody(req);

      const result = await remoteTextProvider.listRemoteModels(body.providerId);

      return json(res, result.ok ? 200 : 502, {
        ok: result.ok,
        models: result.models,
        message: result.message,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/text-runtime/remote-provider/key — save or forget a provider key.
  // The key is never sent back: only whether one exists, and its last four.
  if (
    req.url === "/api/text-runtime/remote-provider/key" &&
    req.method === "POST"
  ) {
    try {
      const body = await readJsonRequestBody(req);

      if (body.action === "clear") {
        await remoteTextProvider.clearKey(body.providerId);

        return json(res, 200, {
          ok: true,
          provider: await remoteTextProvider.providerStatus(),
        });
      }

      await remoteTextProvider.saveKey(body.providerId, body.key);

      return json(res, 200, {
        ok: true,
        provider: await remoteTextProvider.providerStatus(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/text-runtime/remote-provider/local — connect or forget a bridge
  // that runs on this machine (Free Claude Code). It needs no provider API key;
  // the optional token is FCC's own Proxy Authentication token and is stored
  // with the other secrets, never returned to the browser.
  if (
    req.url === "/api/text-runtime/remote-provider/local" &&
    req.method === "POST"
  ) {
    try {
      const body = await readJsonRequestBody(req);

      if (!body.providerId) {
        return json(res, 400, { ok: false, error: "providerId is required." });
      }

      await remoteTextProvider.setLocalProvider({
        providerId: body.providerId,
        enabled: body.enabled !== false,
        baseUrl: body.baseUrl,
        token: body.token,
      });

      return json(res, 200, {
        ok: true,
        provider: await remoteTextProvider.providerStatus(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/text-runtime/remote-provider/test — one short call, so the user
  // finds out whether this account is allowed before relying on it.
  if (
    req.url === "/api/text-runtime/remote-provider/test" &&
    req.method === "POST"
  ) {
    try {
      const testBody = await readJsonRequestBody(req);

      const result = await remoteTextProvider.testRemoteProvider(
        testBody.providerId
      );

      return json(res, result.ok ? 200 : 400, {
        ok: result.ok,
        test: result,
        provider: await remoteTextProvider.providerStatus(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ── Online surfaces (phases 1–4) ───────────────────────────────────────────
  // Every endpoint below is small on purpose: the behaviour lives in its own
  // module, and this router only validates, delegates and answers. No key or
  // token is ever returned to the browser.

  // GET /api/online-surfaces/status — the badge, the policy and the counts.
  if (req.url === "/api/online-surfaces/status" && req.method === "GET") {
    return json(res, 200, { ok: true, ...onlineSurfaces.status() });
  }

  // POST /api/online-surfaces/config — owner-only switches.
  if (req.url === "/api/online-surfaces/config" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const result = onlineSurfaces.setConfig(body || {});
      return json(res, 200, {
        ok: true,
        config: result.config,
        changed: result.changed,
        status: onlineSurfaces.status(),
      });
    } catch (error) {
      return json(res, error.statusCode || 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // GET /api/online-surfaces/catalog — the researched decision table.
  if (req.url === "/api/online-surfaces/catalog" && req.method === "GET") {
    return json(res, 200, { ok: true, catalog: aiCatalog.summary() });
  }

  // GET /api/egress/ledger — the last departures, newest last.
  if (req.url.startsWith("/api/egress/ledger") && req.method === "GET") {
    const parsed = new URL(req.url, "http://localhost");
    const limit = Number(parsed.searchParams.get("limit")) || 200;
    return json(res, 200, {
      ok: true,
      entries: egressLedger.list(limit),
      stats: egressLedger.stats(),
      file: egressLedger.ledgerFile(),
    });
  }

  // GET /api/egress/report — the air-gap attestation. ?format=text is a
  // one-page report a user can save or hand to a client.
  if (req.url.startsWith("/api/egress/report") && req.method === "GET") {
    const parsed = new URL(req.url, "http://localhost");
    const report = egressLedger.report();
    if (parsed.searchParams.get("format") === "text") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(report.attestation);
      return;
    }
    return json(res, 200, { ok: true, report });
  }

  // POST /api/egress/clear — start a fresh evidence window.
  if (req.url === "/api/egress/clear" && req.method === "POST") {
    const body = await readJsonRequestBody(req);
    if (body?.confirm !== true) {
      return json(res, 400, { ok: false, error: "Send confirm: true to clear the Egress Ledger." });
    }
    return json(res, 200, { ok: true, cleared: egressLedger.clear() });
  }

  // GET /api/lan/status — never returns the pairing token.
  if (req.url === "/api/lan/status" && req.method === "GET") {
    return json(res, 200, { ok: true, lan: lanPairing.status() });
  }

  // POST /api/lan/pair — the token is handed back exactly once, from loopback.
  if (req.url === "/api/lan/pair" && req.method === "POST") {
    const body = await readJsonRequestBody(req);
    if (body?.confirm !== true) {
      return json(res, 400, { ok: false, error: "Send confirm: true to pair this device." });
    }
    if (!lanPairing.isLoopback(req)) {
      return json(res, 403, { ok: false, error: "Pairing can only be started on the host computer." });
    }
    const paired = lanPairing.pair();
    return json(res, 200, { ok: true, ...paired, note: "Copy this token into the other device. It is never shown again." });
  }

  // POST /api/lan/revoke
  if (req.url === "/api/lan/revoke" && req.method === "POST") {
    return json(res, 200, { ok: true, lan: lanPairing.revoke() });
  }

  // POST /api/mcp — JSON-RPC 2.0 over HTTP for editors and agents.
  if (req.url === "/api/mcp" && req.method === "POST") {
    const policy = onlineSurfaces.policy();
    if (!policy.mcpEnabled) {
      return json(res, 503, { ok: false, error: "The MCP surface is switched off in Settings > Online surfaces." });
    }
    let rpc = {};
    try {
      rpc = await readJsonRequestBody(req);
    } catch (error) {
      return json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    const answer = await mcpServer.handleRpc(rpc, {
      status: () => onlineSurfaces.status(),
      catalog: () => aiCatalog.summary(),
      egressReport: () => egressLedger.report(),
      chat: async ({ message, system }) => {
        const decision = onlineSurfaces.cloudDecision("work");
        if (!decision.allowed) {
          return { content: "", provider: null, note: decision.reason };
        }
        const result = await remoteTextProvider.streamRemoteChain({
          messages: [
            ...(system ? [{ role: "system", content: system }] : []),
            { role: "user", content: message },
          ],
          policy,
          onEgress: (entry) => egressLedger.record(entry),
        });
        return {
          content: result.content,
          provider: result.providerId,
          note: result.content ? "" : "No free provider answered; load a local GGUF model in LUKE to continue.",
        };
      },
    });
    return json(res, 200, answer);
  }

  // GET /api/channels/status
  if (req.url === "/api/channels/status" && req.method === "GET") {
    return json(res, 200, { ok: true, channels: channelRelay.status() });
  }

  // POST /api/channels/config — tokens go in, booleans come back.
  if (req.url === "/api/channels/config" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      if (!body?.platform && body?.enabled === undefined) {
        return json(res, 400, { ok: false, error: "Give a platform (telegram, discord, line) or enabled: true/false." });
      }
      const channels = channelRelay.configure({ enabled: true, ...body });
      return json(res, 200, { ok: true, channels });
    } catch (error) {
      return json(res, error.statusCode || 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/channels/webhook — inbound message, verified signature,
  // reply returned in the HTTP response (Telegram and Discord support this,
  // so no outbound call is needed for the common case).
  if (req.url.startsWith("/api/channels/webhook") && req.method === "POST") {
    const parsedUrl = new URL(req.url, "http://localhost");
    const platform = String(parsedUrl.searchParams.get("platform") || "").trim();
    const webhookBody = await readJsonRequestBody(req);
    const verdict = channelRelay.verifyWebhook(platform, webhookBody, req.headers);

    if (!verdict.ok) {
      return json(res, 401, { ok: false, error: verdict.reason });
    }

    const inbound = channelInboundText(platform, webhookBody);
    const channelPolicy = onlineSurfaces.policy();
    let reply = "LUKE is online. Open the studio on the host computer to continue.";

    if (inbound && channelPolicy.channelsEnabled && onlineSurfaces.cloudDecision("work").allowed) {
      const result = await remoteTextProvider.streamRemoteChain({
        messages: [{ role: "user", content: inbound }],
        policy: channelPolicy,
        onEgress: (entry) => egressLedger.record(entry),
      });
      if (result.content) reply = result.content;
    }

    egressLedger.record({
      surface: "channel-relay",
      provider: platform,
      url: "",
      method: "POST",
      bytes: Buffer.byteLength(inbound),
      decision: "blocked",
      reason: "inbound webhook; reply returned in the HTTP response",
    });

    if (platform === "telegram" && webhookBody?.message?.chat?.id) {
      return json(res, 200, { method: "sendMessage", chat_id: webhookBody.message.chat.id, text: reply });
    }
    if (platform === "discord") {
      return json(res, 200, { type: 4, data: { content: reply } });
    }
    return json(res, 200, { ok: true, reply });
  }

  // POST /api/channels/send — an explicit outbound reply.
  if (req.url === "/api/channels/send" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const channelPolicy = onlineSurfaces.policy();
      if (!channelPolicy.channelsEnabled) {
        return json(res, 403, { ok: false, error: "Channels are switched off in Settings > Online surfaces." });
      }
      const result = await channelRelay.send(body?.platform, body || {}, {
        recordEgress: (entry) => egressLedger.record(entry),
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/channels/test — a dry run; never reaches the platform.
  if (req.url === "/api/channels/test" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      if (!body?.platform) {
        return json(res, 400, { ok: false, error: "Give a platform to test." });
      }
      const result = await channelRelay.send(body.platform, {
        text: "LUKE channel test",
        chatId: body.chatId,
        channelId: body.channelId,
        userId: body.userId,
        dryRun: true,
      }, { recordEgress: (entry) => egressLedger.record(entry) });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // GET /api/online-media/providers
  if (req.url === "/api/online-media/providers" && req.method === "GET") {
    return json(res, 200, {
      ok: true,
      providers: onlineMedia.providers(),
      enabled: onlineSurfaces.policy().onlineMediaEnabled,
      neverPays: onlineMedia.NEVER_PAYS,
      rule: "Free credit only, including card-backed trial grants. explicitConsent + creditConfirmed are required on every job; the default is a dry run. When the grant is spent LUKE falls back to the local engines — it never tops up, stores card data or pays.",
    });
  }

  // POST /api/online-media/quote
  if (req.url === "/api/online-media/quote" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      return json(res, 200, { ok: true, quote: onlineMedia.quote(body?.providerId, body?.kind) });
    } catch (error) {
      return json(res, error.statusCode || 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // POST /api/online-media/generate — free credit only, never a charge.
  if (req.url === "/api/online-media/generate" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      if (!onlineSurfaces.policy().onlineMediaEnabled) {
        return json(res, 403, { ok: false, error: "Free-credit media is switched off in Settings > Online surfaces." });
      }
      const result = await onlineMedia.generate(body || {}, {
        recordEgress: (entry) => egressLedger.record(entry),
      });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        code: error.code,
        exhausted: error.exhausted === true,
        fallback: error.fallback,
      });
    }
  }

  // POST /api/text-runtime/recovery/stop
  if (
    req.url === "/api/text-runtime/recovery/stop" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      return json(res, 200, {
        ok: true,
        ...stopRuntimeRecoveryGeneration(
          body.conversationId.trim()
        ),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/generate-stream
  if (
    req.url === "/api/text-runtime/generate-stream" &&
    req.method === "POST"
  ) {
    let body;

    try {
      body =
        await readJsonRequestBody(req);
    } catch (error) {
      return json(res, 400, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }

    if (
      typeof body.conversationId !==
        "string" ||
      !body.conversationId.trim()
    ) {
      return json(res, 400, {
        ok: false,
        error:
          "conversationId is required",
      });
    }

    try {
      await streamTextRuntimeGeneration(
        body.conversationId.trim(),
        res,
        {
          modelId:
            body.modelId || null,
          temperature:
            body.temperature,
          topP:
            body.topP,
          maxTokens:
            body.maxTokens,
          stop:
            body.stop,
          response_format:
            body.response_format,
          responseFormat:
            body.responseFormat,
        }
      );

      return;
    } catch (error) {
      if (!res.headersSent) {
        return json(
          res,
          error.statusCode || 500,
          {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : String(error),
          }
        );
      }

      writeTextGenerationEvent(
        res,
        "error",
        {
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );

      res.end();
      return;
    }
  }

  // POST /api/text-runtime/generation/stop
  if (
    req.url === "/api/text-runtime/generation/stop" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      return json(res, 200, {
        ok: true,
        ...stopTextRuntimeGeneration(
          body.conversationId.trim()
        ),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/generation/status
  if (
    req.url === "/api/text-runtime/generation/status" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      return json(res, 200, {
        ok: true,
        ...getTextRuntimeGenerationStatus(
          body.conversationId.trim()
        ),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/session/refresh
  if (
    req.url === "/api/text-runtime/session/refresh" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      const result =
        await refreshTextRuntimeSession(
          body.conversationId.trim(),
          {
            forceMemoryRefresh:
              body.forceMemoryRefresh !==
              false,
            reason:
              String(
                body.reason ||
                "manual-runtime-refresh"
              ),
          }
        );

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/text-runtime/session/status
  if (
    req.url === "/api/text-runtime/session/status" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      return json(res, 200, {
        ok: true,
        ...getTextRuntimeSessionStatus(
          body.conversationId.trim()
        ),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-runtime/restore-prompt
  if (
    req.url === "/api/text-runtime/restore-prompt" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const store =
        readTextChatStore();

      const conversation =
        findTextChatConversation(
          store,
          String(
            body.conversationId || ""
          )
        );

      if (!conversation) {
        return json(res, 404, {
          ok: false,
          error:
            "Conversation was not found.",
        });
      }

      return json(res, 200, {
        ok: true,
        conversationId:
          conversation.id,
        restorePrompt:
          buildConversationRestorePrompt(
            conversation
          ),
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-chat/memory/optimize
  if (
    req.url === "/api/text-chat/memory/optimize" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      const result =
        optimizeTextChatConversation(
          body.conversationId.trim(),
          {
            force:
              body.force === true,
            reason:
              String(
                body.reason ||
                "manual"
              ),
          }
        );

      return json(res, 200, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // POST /api/text-chat/memory/status
  if (
    req.url === "/api/text-chat/memory/status" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.conversationId !==
          "string" ||
        !body.conversationId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error:
            "conversationId is required",
        });
      }

      return json(res, 200, {
        ok: true,
        ...getTextChatMemoryStatus(
          body.conversationId.trim()
        ),
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/text-chat/conversations
  if (
    req.url === "/api/text-chat/conversations" &&
    req.method === "GET"
  ) {
    try {
      const store =
        readTextChatStore();

      return json(res, 200, {
        ok: true,
        lastOpenedConversationId:
          store.lastOpenedConversationId,
        conversations:
          store.conversations,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-chat/conversations
  if (
    req.url === "/api/text-chat/conversations" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      const conversation =
        createTextChatConversation(
          body || {}
        );

      return json(res, 201, {
        ok: true,
        conversation,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  const textChatConversationMatch =
    req.url.match(
      /^\/api\/text-chat\/conversations\/([^/?]+)$/
    );

  if (
    textChatConversationMatch &&
    req.method === "GET"
  ) {
    try {
      const conversationId =
        decodeURIComponent(
          textChatConversationMatch[1]
        );

      const store =
        readTextChatStore();

      const conversation =
        findTextChatConversation(
          store,
          conversationId
        );

      if (!conversation) {
        return json(res, 404, {
          ok: false,
          error:
            "Conversation was not found.",
        });
      }

      store.lastOpenedConversationId =
        conversation.id;

      writeTextChatStore(store);

      return json(res, 200, {
        ok: true,
        conversation,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  if (
    textChatConversationMatch &&
    req.method === "PATCH"
  ) {
    try {
      const conversationId =
        decodeURIComponent(
          textChatConversationMatch[1]
        );

      const body =
        await readJsonRequestBody(req);

      const conversation =
        updateTextChatConversation(
          conversationId,
          body || {}
        );

      return json(res, 200, {
        ok: true,
        conversation,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (
    textChatConversationMatch &&
    req.method === "DELETE"
  ) {
    try {
      const conversationId =
        decodeURIComponent(
          textChatConversationMatch[1]
        );

      const removed =
        deleteTextChatConversation(
          conversationId
        );

      return json(res, 200, {
        ok: true,
        removed,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  const textChatMessageMatch =
    req.url.match(
      /^\/api\/text-chat\/conversations\/([^/?]+)\/messages$/
    );

  if (
    textChatMessageMatch &&
    req.method === "POST"
  ) {
    try {
      const conversationId =
        decodeURIComponent(
          textChatMessageMatch[1]
        );

      const body =
        await readJsonRequestBody(req);

      const result =
        appendTextChatMessage(
          conversationId,
          body || {}
        );

      return json(res, 201, {
        ok: true,
        ...result,
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/text-models/catalog
  if (
    req.url === "/api/text-models/catalog" &&
    req.method === "GET"
  ) {
    try {
      const catalog = readTextModelCatalog();

      return json(res, 200, {
        ok: true,
        catalogId: catalog.catalogId,
        catalogVersion:
          catalog.catalogVersion,
        trust: catalog.trust,
        models: catalog.models,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // GET /api/text-models/download-queue
  if (
    req.url === "/api/text-models/download-queue" &&
    req.method === "GET"
  ) {
    try {
      return json(res, 200, {
        ok: true,
        queue: readTextModelQueue(),
        policy:
          readTextModelPolicy()
            .downloadPolicy,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  // POST /api/text-models/download-queue
  if (
    req.url === "/api/text-models/download-queue" &&
    req.method === "POST"
  ) {
    try {
      const body =
        await readJsonRequestBody(req);

      if (
        typeof body.modelId !== "string" ||
        !body.modelId.trim()
      ) {
        return json(res, 400, {
          ok: false,
          error: "modelId is required",
        });
      }

      const item =
        await enqueueTextModel(
          body.modelId.trim(),
          typeof body.variantId === "string"
            ? body.variantId.trim()
            : undefined
        );

      return json(res, 201, {
        ok: true,
        item,
        message:
          "เพิ่มโมเดลลงคิวดาวน์โหลดแล้ว",
      });
    } catch (error) {
      return json(
        res,
        error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  // GET /api/runtime/dependencies
  if (
    req.url === "/api/runtime/dependencies" &&
    req.method === "GET"
  ) {
    try {
      return json(
        res,
        200,
        buildRuntimeDependencyStatus()
      );
    } catch (error) {
      return json(res, error.statusCode || 500, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }

  if (req.url === "/api/health" && req.method === "GET") {
    return json(res, 200, await getHealth());
  }

  // POST /api/restart — the button behind "the server is older than the app"
  //
  // Registering routes happens at boot, so a `git pull` cannot reach a process
  // that is already running. This is the one request that can.
  if (req.url === "/api/restart" && req.method === "POST") {
    // The server listens on 0.0.0.0, so "it is local" is not assumed.
    const remote = String(req.socket.remoteAddress || "");
    const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (!loopback) {
      return json(res, 403, { ok: false, error: "Only this machine can restart the backend." });
    }
    // A form, an <img>, or a link cannot send either of these: the custom header
    // forces a preflight, and the preflight does not allow it.
    if (String(req.headers["x-luke-restart"] || "") !== "1") {
      return json(res, 400, { ok: false, error: 'Send "X-Luke-Restart: 1" to confirm a restart.' });
    }
    if (!/^application\/json/i.test(String(req.headers["content-type"] || ""))) {
      return json(res, 415, { ok: false, error: "Content-Type must be application/json." });
    }
    if (restartPending) {
      return json(res, 202, { ok: true, restarting: true, already: true, exitCode: RESTART_EXIT_CODE });
    }
    restartPending = true;
    const restartSource = readRuntimeSource();
    console.log(`  [restart] requested — exiting ${RESTART_EXIT_CODE} so the launcher starts a fresh backend`);
    json(res, 200, {
      ok: true,
      restarting: true,
      exitCode: RESTART_EXIT_CODE,
      pid: process.pid,
      commit: restartSource.available ? restartSource.shortCommit : "",
    });
    // Let the response reach the browser before the sockets close.
    setTimeout(() => { shutdownAll(RESTART_EXIT_CODE); }, 300);
    return;
  }

  // GET /api/diagnostics
  if (req.url === "/api/diagnostics" && req.method === "GET") {
    return json(res, 200, {
      generatedAt: new Date().toISOString(),
      health: await getHealth(),
      cleanupCandidates: getCleanupCandidates(),
      download: downloadState,
      generation: generationState,
      llm: {
        ready: llmReady,
        running: llmProc !== null,
        error: llmError,
        settings: llmSettings,
        port: PORT_LLM,
      },
      speech: {
        ready: speechReady,
        error: speechError,
        settings: speechSettings,
        backend: getSpeechBackend(),
        transcription: speechTranscriptionState,
      },
      hardware: getHardwareSpecs(),
      telemetry: getTelemetry(),
    });
  }

  // GET /api/cleanup-candidates
  if (req.url === "/api/cleanup-candidates" && req.method === "GET") {
    return json(res, 200, { candidates: getCleanupCandidates() });
  }

  // POST /api/cleanup
  if (req.url === "/api/cleanup" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return;
      const deleted = cleanupSelected(Array.isArray(body.ids) ? body.ids : []);
      return json(res, 200, { ok: true, deleted });
    } catch (err) {
      console.error("  [api] Cleanup failed:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

  // GET /api/backend-status
  if (req.url === "/api/backend-status" && req.method === "GET") {
    return json(res, 200, {
      ready: backendReady || openvinoReady,
      running: backendProc !== null || openvinoProc !== null,
      activeRuntimes: getActiveRuntimes(),
      memoryBudget: {
        ...evaluateModelMemoryBudget({ targetPaths: [], targetType: "status" }),
        calibration: memoryCalibration.status(),
      },
      resourceGovernor: resourceGovernorStatus,
      port: PORT_BACKEND,
      preferredPort: PREFERRED_BACKEND_PORT,
      error: backendError,
      loading: backendLoadState,
      unloading: backendUnloadState,
      settings: currentSettings,
      build: SERVER_BUILD,
    });
  }

  // ── Code AI: the best free coding models for *this* machine ───────────────
  // The same catalog the CLI uses (app/config/coding-agent-models.json), ranked
  // by what actually fits: weights + a KV cache big enough for an agent's own
  // prompt, on the memory this machine can address. Every entry carries the
  // download it would take, so the library can offer one click instead of a
  // link the user has to match to a filename by eye.
  if (/^\/api\/coding-models(\?|$)/.test(req.url || "") && req.method === "GET") {
    try {
      const requested = new URL(req.url, "http://127.0.0.1").searchParams.get("systemRamGb");
      const requestedRam = Number(requested);
      const measured = Number.isFinite(requestedRam) && requestedRam > 0;
      const systemRamGb = measured ? requestedRam : os.totalmem() / (1024 ** 3);
      const workingSetGb = measured ? 0 : memoryCalibration.workingSetGb();
      return json(res, 200, codingAgentModels.describeCodingModels({
        systemRamGb,
        workingSetGb,
        llmModelsDir: LLM_MODELS,
      }));
    } catch (error) {
      return json(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ── Chat and Work have their own model slots ──────────────────────────────
  // GET  /api/text-profiles            both slots, what is resident, warnings
  // POST /api/text-profiles            save one slot {profile, model, contextSize, ...}
  // POST /api/text-profiles/activate   make that slot resident (swaps the GGUF)
  function describeResidentTextModel() {
    return {
      model: path.basename(String(llmSettings.model || "")),
      port: PORT_LLM,
      ready: Boolean(llmReady),
      running: Boolean(llmProc),
      toolCalling: llmSettings.toolCalling === true,
      contextSize: llmSettings.contextSize || 0,
      loading: llmProc ? describeLlmLoad() : null,
      error: llmError || "",
    };
  }

  if (req.url === "/api/text-profiles" && req.method === "GET") {
    const described = textProfiles.describe({ resident: describeResidentTextModel() });
    return json(res, 200, { ok: true, ...described, activeProfile: activeTextProfileId || described.activeProfile });
  }

  if (req.url === "/api/text-profiles" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const id = String(body.profile || "").toLowerCase();
    try {
      const saved = textProfiles.saveProfile(id, body);
      const described = textProfiles.describe({ resident: describeResidentTextModel() });
      // `warnings` is per slot ({chat, work}); what this save produced for the
      // slot just written goes under its own key so the two never collide.
      return json(res, 200, {
        ok: true,
        profile: saved.profile,
        slotWarnings: saved.warnings,
        ...described,
        activeProfile: activeTextProfileId || described.activeProfile,
      });
    } catch (error) {
      return json(res, error.statusCode || 400, { ok: false, error: error.message });
    }
  }

  if (req.url === "/api/text-profiles/activate" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const id = String(body.profile || "").toLowerCase();
    if (!textProfiles.IDS.includes(id)) {
      return json(res, 400, { ok: false, error: `Unknown profile "${id}". Use chat or work.` });
    }
    try {
      const settings = textProfiles.settingsFor(id);
      const residentModel = path.basename(String(llmSettings.model || ""));
      if (llmReady && residentModel === settings.model) {
        activeTextProfileId = id;
        return json(res, 200, {
          ok: true,
          profile: id,
          switched: false,
          model: settings.model,
          port: PORT_LLM,
          settings: { ...llmSettings, temperature: settings.temperature },
        });
      }
      await runExclusiveLlmOperation(() => startLlm(settings));
      activeTextProfileId = id;
      return json(res, 200, {
        ok: true,
        profile: id,
        switched: true,
        model: settings.model,
        port: PORT_LLM,
        settings: llmSettings,
      });
    } catch (error) {
      llmError = error.message || String(error);
      if (error.code !== "MODEL_ALREADY_ACTIVE") {
        await runExclusiveLlmOperation(() => killLlm());
      }
      return json(res, error.statusCode || jsonErrorStatus(error), {
        ok: false,
        error: llmError,
        code: error.code || "",
      });
    }
  }

  if (req.url === "/api/llm/status" && req.method === "GET") {
    const backend = getLlmBackend();
    const probe = getLlmBackendProbe();
    const recentLoads = loadHistory.read(LLM_PREFS_DIR);
    return json(res, 200, {
      ready: llmReady,
      running: llmProc !== null,
      port: PORT_LLM,
      preferredPort: PREFERRED_LLM_PORT,
      error: llmError,
      loading: describeLlmLoad(),
      // What the last load cost and what the next one should cost, so a slow
      // load can be explained without reading the terminal.
      lastLoad: lastLlmLoadReport,
      // The same numbers, but not forgotten at the next restart, and separated
      // into "from the model's own disk" and "from the internal copy".
      loadHistory: recentLoads,
      loadSummary: loadHistory.summarize(recentLoads),
      loadOutlook: lastLlmLoadOutlook,
      mmap: describeMmap(),
      settings: llmSettings,
      // Both Model settings sliders take their ends from the bounds the request
      // actually applies, rather than keeping a copy of them: a copy is how the
      // Batch Size slider came to offer 64 while the request stopped at 128, and
      // how the Context Size slider came to stop at 20000 while LUKE_LLM_MAX_CONTEXT
      // can raise the ceiling to 262144.
      contextCeiling: LLM_CONTEXT_CEILING,
      batchWindow: { min: LLM_BATCH_SIZE_MIN, max: LLM_BATCH_SIZE_MAX },
      maxAnswerTokens: LLM_MAX_ANSWER_TOKENS,
      backendInstalled: Boolean(backend),
      backendMode: backend?.mode || "",
      backendPath: backend?.path || "",
      selectedBackend: probe.selected,
      availableBackends: probe.available,
    });
  }

  // "How long will this take?" asked before the button is pressed, rather than
  // after the spinner has been spinning for a minute. The volume measured is the
  // one the load will actually read (the cache copy when it is fresh, exactly as
  // startLlm decides), and the answer is in the same words the load prints.
  if (req.url.startsWith("/api/llm/load-outlook") && req.method === "GET") {
    const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const filename = path.basename(String(parsed.searchParams.get("model") || llmSettings.model || "").trim());
    if (!filename) return json(res, 400, { ok: false, error: "model is required" });
    const modelPath = path.join(LLM_MODELS, filename);
    try {
      if (!pathInside(modelPath, LLM_MODELS)) throw new Error("that path is outside the models folder");
      const stats = fs.statSync(modelPath);
      if (!stats.isFile()) throw new Error("that is a folder, not a model file");
      let loadPath = modelPath;
      try {
        const plan = await modelCache.cachedCopyFor(modelPath);
        if (plan.cached && pathInside(plan.cachedPath, plan.cacheDir)) loadPath = plan.cachedPath;
      } catch (_) {}
      const loadStats = loadPath === modelPath ? stats : fs.statSync(loadPath);
      const speed = loadOutlook.volumeSpeed(loadPath);
      const decision = decideMmapForModel(llmSettings.mmap !== false, loadPath);
      const outlook = loadOutlook.outlook({
        filename,
        sizeBytes: loadStats.size,
        volume: describeVolumeLabel(loadPath),
        bytesPerSecond: speed ? speed.bytesPerSecond : 0,
        cached: loadPath !== modelPath,
        mmapDisabled: !decision.mmap,
      });
      return json(res, 200, {
        ok: true,
        model: filename,
        sizeBytes: loadStats.size,
        cached: loadPath !== modelPath,
        outlook,
        lastLoad: lastLlmLoadReport,
      });
    } catch (error) {
      return json(res, 404, { ok: false, error: `That model cannot be measured: ${error.message}` });
    }
  }

  // "Auto" is a number the app chose, so it has to be a number the app can show.
  // The same arithmetic the load uses decides the answer, and the next rung of
  // the ladder is included with its price so the trade can be read instead of
  // guessed at.
  if (req.url.startsWith("/api/llm/context-plan") && req.method === "GET") {
    const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const filename = path.basename(String(parsed.searchParams.get("model") || llmSettings.model || "").trim());
    if (!filename) return json(res, 400, { ok: false, error: "model is required" });
    try {
      const backend = getLlmBackend();
      const isGpu = backendRunsOnGpu(backend);
      const { plan, residentNote } = evaluateContextPlan(filename, isGpu);
      const index = CONTEXT_LADDER.indexOf(plan.contextSize);
      const nextTokens = index > 0 ? CONTEXT_LADDER[index - 1] : 0;
      const next = nextTokens
        ? {
            tokens: nextTokens,
            kvGb: Number(((plan.kvGbPer4096 * nextTokens) / 4096).toFixed(2)),
            fits: (plan.kvGbPer4096 * nextTokens) / 4096 <= plan.kvBudgetGb,
            // How far over the KV budget the bigger window goes, so the card can
            // say by how much rather than just "no".
            overByGb: Number(Math.max(0, (plan.kvGbPer4096 * nextTokens) / 4096 - plan.kvBudgetGb).toFixed(2)),
          }
        : null;
      const savedContextSize = Number(llmSettings.__loadProfile?.contextSize ?? llmSettings.contextSize) || 0;
      return json(res, 200, {
        ok: true,
        model: filename,
        isGpu,
        automatic: plan.contextSize,
        savedContextSize,
        effective: savedContextSize > 0 ? Math.max(512, Math.min(LLM_CONTEXT_CEILING, savedContextSize)) : plan.contextSize,
        plan,
        next,
        residentNote,
      });
    } catch (error) {
      return json(res, 404, { ok: false, error: `That model cannot be planned: ${error.message}` });
    }
  }

  if (req.url === "/api/llm/processes" && req.method === "GET") {
    // "Why are there two llama-server processes and which one is stale" answered
    // without a terminal: the ones this server owns, and any orphans.
    return json(res, 200, { ok: true, ...describeBackends() });
  }

  if (req.url.startsWith("/api/llm/backends") && req.method === "GET") {
    const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    return json(res, 200, { ok: true, ...getLlmBackendProbe(parsed.searchParams.get("refresh") === "1") });
  }

  if (req.url === "/api/llm/stats" && req.method === "GET") {
    return json(res, 200, getLlmRuntimeStats());
  }

  if (req.url === "/api/llm/model-settings" && req.method === "GET") {
    return json(res, 200, { ok: true, ...getPersistedLlmModelSettings() });
  }

  if (req.url === "/api/llm/model-settings" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const filename = path.basename(String(body.model || ""));
    if (!filename) return json(res, 400, { ok: false, error: "model is required" });
    const updated = updateLlmModelSettings(filename, {
      preferredBackend: body.preferredBackend ? String(body.preferredBackend).toLowerCase() : undefined,
    });
    return json(res, 200, { ok: true, model: filename, settings: updated });
  }

  if (req.url === "/api/llm/conversations" && req.method === "GET") {
    return json(res, 200, { ok: true, conversations: listChatConversations() });
  }

  if (req.url === "/api/llm/save-conversation" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      const conversation = saveChatConversation(body.conversation || body);
      return json(res, 200, { ok: true, conversation });
    } catch (err) {
      console.error("  [api] Failed to save chat conversation:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.url === "/api/llm/delete-conversation" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      const deleted = deleteChatConversation(body.id);
      return json(res, 200, { ok: true, deleted });
    } catch (err) {
      console.error("  [api] Failed to delete chat conversation:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.url === "/api/llm/models" && req.method === "GET") {
    return json(res, 200, { models: getLlmModels() });
  }

  if (req.url.startsWith("/api/huggingface/models") && req.method === "GET") {
    const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const query = String(parsed.searchParams.get("query") || "").slice(0, 120);
    const filters = String(parsed.searchParams.get("filters") || "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter((value) => ["vision", "uncensored"].includes(value));
    const page = Math.max(1, Math.min(20, Number(parsed.searchParams.get("page")) || 1));
    const pageSize = 9;
    try {
      const rankedModels = await searchHuggingFaceModels(query, [...new Set(filters)]);
      const start = (page - 1) * pageSize;
      const pageModels = rankedModels.slice(start, start + pageSize);
      const models = await Promise.all(pageModels.map(addHuggingFaceFileSize));
      return json(res, 200, {
        ok: true,
        source: "huggingface",
        models,
        page,
        hasMore: start + models.length < rankedModels.length,
      });
    } catch (err) {
      return json(res, 502, { ok: false, error: err.message || "Hugging Face search failed." });
    }
  }

  if (req.url === "/api/llm/start" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      await runExclusiveLlmOperation(() => startLlm(body));
      activeTextProfileId = textProfiles.classify(llmSettings.model) || activeTextProfileId;
      return json(res, 200, { ok: true, ready: llmReady, port: PORT_LLM, settings: llmSettings });
    } catch (err) {
      llmError = err.message || String(err);
      if (err.code !== "MODEL_ALREADY_ACTIVE") {
        await runExclusiveLlmOperation(() => killLlm());
      }
      return json(res, jsonErrorStatus(err), {
        ok: false,
        error: llmError,
        code: err.code || "",
        activeRuntime: err.activeRuntime || null,
        ...(err.governor ? { governor: err.governor } : {}),
      });
    }
  }

  if (req.url === "/api/llm/stop" && req.method === "POST") {
    await runExclusiveLlmOperation(() => killLlm());
    return json(res, 200, { ok: true });
  }

  if (req.url === "/api/llm/benchmark" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      const result = await runExclusiveLlmOperation(() => benchmarkLlmModel(body));
      return json(res, 200, result);
    } catch (err) {
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

  // ── Text Model Arena — several chat models answer at once, best answer wins ──
  // LUKE_AI_TEXT_MODEL_ARENA_API_V1

  if (req.url === "/api/llm/arena/policy" && req.method === "GET") {
    return json(res, 200, { ok: true, policy: readModelArenaPolicy() });
  }

  if (req.url === "/api/llm/arena/policy" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      const current = readModelArenaPolicy();
      const overrides = readArenaPolicyOverrides();
      const patch = body && typeof body === "object" ? body : {};
      const next = {
        ...current,
        selection: { ...(current.selection || {}), ...(patch.selection || {}) },
        judge: { ...(current.judge || {}), ...(patch.judge || {}) },
        evaluation: { ...(current.evaluation || {}), ...(patch.evaluation || {}) },
      };
      const maximum = Math.max(2, Math.min(4, Number(next.selection.maximumModels) || 3));
      // Only the choices the user made are persisted — and they are persisted
      // outside of git so an update never collides with local usage.
      const nextOverrides = {
        ...overrides,
        selection: {
          ...(overrides.selection || {}),
          maximumModels: maximum,
          minimumModels: Math.min(2, maximum),
        },
        judge: { ...(overrides.judge || {}), enabled: next.judge.enabled !== false },
      };
      next.selection.maximumModels = maximum;
      next.selection.minimumModels = Math.min(2, maximum);
      next.judge.enabled = next.judge.enabled !== false;
      const saved = writeArenaPolicyOverrides(nextOverrides);
      return json(res, 200, { ok: true, policy: next, saved: saved });
    } catch (err) {
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.url === "/api/llm/arena/status" && req.method === "GET") {
    try {
      return json(res, 200, {
        ...getTextModelPool().getStatus(),
        memoryBudget: {
          ...evaluateModelMemoryBudget({ targetPaths: [], targetType: "arena" }),
          calibration: memoryCalibration.status(),
        },
      });
    } catch (err) {
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.url === "/api/llm/arena/load" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      const arenaPolicy = readModelArenaPolicy();
      const requestedModelIds = normalizeArenaModelIds(body.modelIds, arenaPolicy);
      const pool = getTextModelPool();
      const { plan, notes } = await planArenaRound(requestedModelIds, arenaPolicy);
      if (plan.blocking) {
        return json(res, 507, {
          ok: false,
          error: plan.blocking.message,
          code: plan.blocking.code,
          memoryBudget: plan.budget,
        });
      }
      const result = await pool.ensureLoaded(plan.modelIds, body.options || {});
      return json(res, 200, {
        ok: true,
        modelIds: plan.modelIds,
        dropped: plan.dropped,
        instances: result.instances,
        failures: result.failures || [],
        warnings: [...notes, ...plan.dropped, ...(result.warnings || [])],
        capacity: pool.estimateCapacity(plan.modelIds),
      });
    } catch (err) {
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.url === "/api/llm/arena/unload" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    // A bare POST used to answer 200 {ok:true, unloaded:false} while freeing
    // nothing, so a caller asking "unload the arena" was told it worked and then
    // blamed the model fit for the memory it still held.
    if (body.all !== true && !body.modelId) {
      return json(res, 400, {
        ok: false,
        unloaded: false,
        error: 'arena/unload needs {"all":true} or {"modelId":"<id>"}',
      });
    }
    const pool = getTextModelPool();
    if (body.all === true) {
      const result = await pool.unloadAll();
      return json(res, 200, { ok: true, unloaded: result.unloaded });
    }
    const result = await pool.unloadModel(body.modelId);
    return json(res, 200, { ok: true, ...result });
  }

  if (req.url === "/api/llm/arena/generate-stream" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    noteEngineUsed("arena");
    await streamArenaGeneration(req, res, body);
    return;
  }

  if (req.url === "/api/llm/arena/stop" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    return json(res, 200, { ok: true, ...stopArenaGeneration(body.conversationId) });
  }

  if (req.url === "/api/llm/arena/select" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const pool = getTextModelPool();
    const feedback = pool.recordFeedback(path.basename(String(body.modelId || "")), {
      chosen: body.chosen === true,
      rating: body.rating === "up" || body.rating === "down" ? body.rating : null,
    });
    return json(res, 200, { ok: true, feedback });
  }

  if (req.url === "/api/speech/status" && req.method === "GET") {
    const backend = getSpeechBackend();
    return json(res, 200, {
      ok: true,
      ready: speechReady,
      running: speechReady,
      port: PORT_SPEECH,
      preferredPort: PREFERRED_SPEECH_PORT,
      backendInstalled: Boolean(backend.cli),
      backendPath: backend.cli || "",
      serverPath: backend.server || "",
      backendMode: backend.mode,
      backendPreference: backend.preference,
      backends: backend.candidates,
      error: speechError,
      settings: speechSettings,
      transcription: speechTranscriptionState,
    });
  }

  if (req.url === "/api/speech/models" && req.method === "GET") {
    return json(res, 200, { ok: true, models: getSpeechModels() });
  }

  if (req.url === "/api/speech/start" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      await runExclusiveSpeechOperation(() => startSpeech(body));
      return json(res, 200, { ok: true, ready: speechReady, settings: speechSettings, port: PORT_SPEECH });
    } catch (err) {
      speechError = err.message || String(err);
      return json(res, jsonErrorStatus(err), { ok: false, error: speechError, code: err.code || "", activeRuntime: err.activeRuntime || null });
    }
  }

  if (req.url === "/api/speech/stop" && req.method === "POST") {
    await stopSpeech();
    return json(res, 200, { ok: true });
  }

  if (req.url.startsWith("/api/speech/transcribe") && req.method === "POST") {
    const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    try {
      const audio = await readBinaryBody(req);
      const result = await runExclusiveSpeechOperation(() => transcribeWavBuffer(audio, {
        model: parsed.searchParams.get("model") || speechSettings.model,
        language: parsed.searchParams.get("language") || "auto",
        filename: parsed.searchParams.get("filename") || req.headers["x-filename"] || "recording.wav",
        threads: parsed.searchParams.get("threads") || speechSettings.threads,
        backendPreference: parsed.searchParams.get("backendPreference") || speechSettings.backendPreference,
        translate: parsed.searchParams.get("translate") === "true",
      }));
      return json(res, 200, { ok: true, transcription: result });
    } catch (err) {
      speechError = err.message || String(err);
      return json(res, err.statusCode || (err.message?.includes("too large") ? 413 : 500), { ok: false, error: speechError });
    }
  }

  if (req.url === "/api/speech/download-model" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const modelId = String(body.modelId || body.model_id || body.model || "");
    const catalogModel = SPEECH_MODEL_CATALOG.find((model) => model.id === modelId || model.filename === modelId);
    const url = body.url ? String(body.url) : (catalogModel ? `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${catalogModel.filename}` : "");
    const filename = path.basename(String(body.filename || catalogModel?.filename || ""));
    if (!url || !filename || !filename.toLowerCase().endsWith(".bin")) {
      return json(res, 400, { ok: false, error: "A speech model .bin URL or catalog model id is required." });
    }
    try {
      const job = startModelDownload(url, filename, SPEECH_MODELS, "speech");
      return json(res, 200, { ok: true, message: "Speech model download started", filename, downloadId: job.id });
    } catch (err) {
      return json(res, 409, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.url.startsWith("/api/speech/import-model") && req.method === "POST") {
    try {
      const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const result = await streamModelUpload(req, parsed.searchParams.get("filename"), SPEECH_MODELS, "speech");
      return json(res, 200, { ok: true, message: `Imported ${result.filename}`, model: result });
    } catch (err) {
      console.error("  [api] Failed to import speech model:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

  if (req.url === "/api/speech/delete-model" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const filename = path.basename(String(body.filename || ""));
    const modelPath = path.join(SPEECH_MODELS, filename);
    if (!filename || !pathInside(modelPath, SPEECH_MODELS)) {
      return json(res, 400, { ok: false, error: "Invalid filename" });
    }
    if (speechSettings.model === filename) await stopSpeech();
    try {
      fs.unlinkSync(modelPath);
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, err.statusCode || (err.code === "ENOENT" ? 404 : 500), { ok: false, error: err.code === "ENOENT" ? "Speech model not found" : err.message });
    }
  }

  if (req.url === "/api/speech/transcriptions" && req.method === "GET") {
    return json(res, 200, { ok: true, transcriptions: listTranscriptions() });
  }

  if (req.url === "/api/speech/delete-transcription" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const filename = path.basename(String(body.filename || ""));
    if (!filename || !filename.endsWith(".json")) {
      return json(res, 400, { ok: false, error: "Invalid filename" });
    }
    const jsonPath = path.join(TRANSCRIPTIONS, filename);
    if (!pathInside(jsonPath, TRANSCRIPTIONS)) {
      return json(res, 400, { ok: false, error: "Invalid path" });
    }
    try {
      if (!fs.existsSync(jsonPath)) {
        return json(res, 404, { ok: false, error: "Transcription metadata not found" });
      }
      
      const metadata = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      const textFile = metadata.textFile ? path.basename(String(metadata.textFile)) : "";
      
      fs.unlinkSync(jsonPath);
      
      if (textFile) {
        const textPath = path.join(TRANSCRIPTIONS, textFile);
        if (pathInside(textPath, TRANSCRIPTIONS) && fs.existsSync(textPath)) {
          fs.unlinkSync(textPath);
        }
      }
      
      return json(res, 200, { ok: true });
    } catch (err) {
      console.error("  [api] Failed to delete transcription:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

  if (req.url === "/api/tts/status" && req.method === "GET") {
    const runtime = getTtsRuntimeStatus();
    return json(res, 200, {
      ok: true,
      ready: ttsReady,
      running: ttsReady,
      port: PORT_TTS,
      preferredPort: PREFERRED_TTS_PORT,
      runtimeInstalled: runtime.installed,
      runtimePath: runtime.runtime,
      workerPath: runtime.worker,
      cachePath: runtime.cache,
      backendMode: runtime.backendMode,
      error: ttsError,
      settings: ttsSettings,
      generation: ttsGenerationState,
      voices: TTS_VOICES,
      systemTts: getSystemTtsStatus(),
    });
  }

  if (req.url === "/api/tts/models" && req.method === "GET") {
    return json(res, 200, { ok: true, models: getTtsModels(), voices: TTS_VOICES, systemTts: getSystemTtsStatus() });
  }

  if (req.url === "/api/tts/start" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      await runExclusiveTtsOperation(() => startTts(body));
      return json(res, 200, { ok: true, ready: ttsReady, settings: ttsSettings, port: PORT_TTS });
    } catch (err) {
      ttsError = err.message || String(err);
      return json(res, jsonErrorStatus(err), { ok: false, error: ttsError, code: err.code || "", activeRuntime: err.activeRuntime || null });
    }
  }

  if (req.url === "/api/tts/stop" && req.method === "POST") {
    await stopTts();
    return json(res, 200, { ok: true });
  }

  if (req.url === "/api/tts/speak" && req.method === "POST") {
    const body = await readJsonBody(req, res, 512 * 1024);
    if (!body) return;
    try {
      if (!ttsReady || (body.model && ttsSettings.model !== body.model)) {
        await runExclusiveTtsOperation(() => startTts(body));
      }
      const output = await runExclusiveTtsOperation(() => synthesizeTts(body.text, body));
      return json(res, 200, { ok: true, output });
    } catch (err) {
      ttsError = err.message || String(err);
      return json(res, jsonErrorStatus(err), { ok: false, error: ttsError, code: err.code || "", activeRuntime: err.activeRuntime || null });
    }
  }

  if (req.url === "/api/tts/system-speak" && req.method === "POST") {
    const body = await readJsonBody(req, res, 512 * 1024);
    if (!body) return;
    try {
      const output = await synthesizeSystemTts(body.text, body);
      return json(res, 200, { ok: true, output });
    } catch (err) {
      ttsError = err.message || String(err);
      return json(res, jsonErrorStatus(err), { ok: false, error: ttsError, code: err.code || "" });
    }
  }

  if (req.url === "/api/tts/download-model" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      const model = installTtsCatalogModel(body.modelId || body.model_id || body.model || body.filename);
      return json(res, 200, { ok: true, message: "TTS model manifest installed", filename: model.filename, model });
    } catch (err) {
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.url.startsWith("/api/tts/import-model") && req.method === "POST") {
    try {
      const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const result = await streamModelUpload(req, parsed.searchParams.get("filename"), TTS_MODELS, "tts");
      return json(res, 200, { ok: true, message: `Imported ${result.filename}`, model: result });
    } catch (err) {
      console.error("  [api] Failed to import TTS model:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

  if (req.url === "/api/tts/delete-model" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const filename = path.basename(String(body.filename || ""));
    const modelPath = path.join(TTS_MODELS, filename);
    if (!filename || !filename.endsWith(".json") || !pathInside(modelPath, TTS_MODELS)) {
      return json(res, 400, { ok: false, error: "Invalid filename" });
    }
    if (ttsSettings.model === filename) await stopTts();
    try {
      fs.unlinkSync(modelPath);
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, err.statusCode || (err.code === "ENOENT" ? 404 : 500), { ok: false, error: err.code === "ENOENT" ? "TTS model not found" : err.message });
    }
  }

  if (req.url === "/api/tts/outputs" && req.method === "GET") {
    return json(res, 200, { ok: true, outputs: listTtsOutputs() });
  }

  if (req.url === "/api/tts/delete-output" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const filename = path.basename(String(body.filename || ""));
    if (!filename || !filename.endsWith(".json")) {
      return json(res, 400, { ok: false, error: "Invalid filename" });
    }
    const jsonPath = path.join(TTS_OUTPUTS, filename);
    if (!pathInside(jsonPath, TTS_OUTPUTS)) {
      return json(res, 400, { ok: false, error: "Invalid path" });
    }
    try {
      if (!fs.existsSync(jsonPath)) {
        return json(res, 404, { ok: false, error: "TTS output metadata not found" });
      }
      const metadata = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      const audioFile = metadata.audioFile ? path.basename(String(metadata.audioFile)) : "";
      fs.unlinkSync(jsonPath);
      if (audioFile) {
        const audioPath = path.join(TTS_OUTPUTS, audioFile);
        if (pathInside(audioPath, TTS_OUTPUTS) && fs.existsSync(audioPath)) {
          fs.unlinkSync(audioPath);
        }
      }
      return json(res, 200, { ok: true });
    } catch (err) {
      console.error("  [api] Failed to delete TTS output:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

function isOomError(msg) {
  if (!msg) return false;
  const lower = String(msg).toLowerCase();
  return lower.includes("out of memory") ||
         lower.includes("failed to allocate") ||
         lower.includes("failed to initialize the context") ||
         lower.includes("oom") ||
         lower.includes("not enough memory") ||
         lower.includes("allocation failed") ||
         lower.includes("failed to create context");
}

async function retryLowerContext() {
  const currentCtx = llmSettings.contextSize || 4096;
  const contextLadder = [20000, 16384, 12288, 8192, 4096, 2048, 1024, 512];
  const nextLimit = contextLadder.find(limit => limit < currentCtx);
  if (!nextLimit) {
    throw new Error("Cannot lower context size any further.");
  }
  console.log(`  [llm] Retrying with lower context limit: ${nextLimit} (was ${currentCtx})`);
  
  const originalModel = llmSettings.model;
  const newSettings = {
    model: originalModel,
    threads: llmSettings.threads,
    contextSize: nextLimit,
    gpuLayers: llmSettings.gpuLayers,
    enableThinking: llmSettings.enableThinking,
  };
  
  await runExclusiveLlmOperation(() => startLlm(newSettings));
}

function getMessageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => {
      if (typeof item === "string") return item;
      if (typeof item?.text === "string") return item.text;
      if (typeof item?.content === "string") return item.content;
      return "";
    }).join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (typeof content.content === "string") return content.content;
  }
  return "";
}

function getLastUserQuery(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      return getMessageText(messages[i].content).trim();
    }
  }
  return "";
}

async function augmentMessagesWithWebSearch(messages, body) {
  if (body.useWeb !== true && body.use_web !== true) {
    return { messages, webSources: [], webContext: "" };
  }
  const query = String(body.webQuery || body.query || getLastUserQuery(messages) || "").trim();
  if (!query) return { messages, webSources: [], webContext: "" };

  const result = await comprehensiveWebSearch(query, {
    timeFilter: body.timeFilter || body.time_filter || "any",
    resultLimit: body.webResultLimit || 5,
    fetchLimit: body.webFetchLimit || 3,
    cacheDir: WEB_SEARCH_CACHE,
  });
  if (!result.context || !result.sources.length) {
    return { messages, webSources: [], webContext: "" };
  }
  let insertAt = 0;
  while (insertAt < messages.length && messages[insertAt]?.role === "system") {
    insertAt += 1;
  }
  const augmentedMessages = [
    ...messages.slice(0, insertAt),
    { role: "user", content: result.context },
    ...messages.slice(insertAt),
  ];
  return {
    messages: augmentedMessages,
    webSources: result.sources,
    webContext: result.context,
  };
}

/**
 * Is llama.cpp still answering? Used to tell the difference between "the model
 * died" and "this one request was rejected".
 */
async function isLlmPortAlive() {
  try {
    await requestJson(`http://127.0.0.1:${PORT_LLM}/health`, null, 1500);
    return true;
  } catch (_) {
    return false;
  }
}

async function describeStreamFailure(error) {
  const alive = await isLlmPortAlive();
  if (!alive) {
    llmReady = false;
    return "The text model stopped running and has to be loaded again. This usually means llama.cpp ran out of memory or was closed; load the model once more, or use a smaller context size.";
  }
  if (isConnectionLossError(error?.message)) {
    return "The text model closed the connection before it finished. The request was most likely too large for its context window — start a new chat, or load the model with a larger context size.";
  }
  return error?.message || "The text model did not respond.";
}

async function doLlmChat(req, res, body, retryCount = 0) {
  try {
    const isStream = body.stream === true;
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    const webAugmentation = await augmentMessagesWithWebSearch(rawMessages, body);

    // Continuous chat: the conversation the user sees is never shortened, only
    // the payload that goes to llama.cpp is compacted once it approaches the
    // context window.
    const compactionConfig = readContextCompactionConfig(ROOT);
    const answerTokens = Math.max(
      128,
      Math.min(LLM_MAX_ANSWER_TOKENS, Number(body.max_tokens) || Number(body.maxTokens) || 1024)
    );
    const requestMessages = compactionConfig.enabled === false
      ? webAugmentation.messages
      : (
          await compactForChat(webAugmentation.messages, {
            config: compactionConfig,
            contextTokens: Number(llmSettings.contextSize) || 4096,
            answerTokens,
            summaryPort: PORT_LLM,
            model: llmSettings.model || "local-model",
            acquireSlot: () => holdLlmSlot("compaction summary"),
          })
        ).messages;

    if (requestMessages.length !== webAugmentation.messages.length) {
      const saved = payloadTokens(webAugmentation.messages) - payloadTokens(requestMessages);
      console.log(
        `  [chat] context compaction: ${webAugmentation.messages.length} → ${requestMessages.length} ` +
          `messages (saved about ${saved} tokens of ${Number(llmSettings.contextSize) || 4096}).`
      );
    }

    const fittedMessages = await fitMessagesToContext(requestMessages, {
      contextTokens: Number(llmSettings.contextSize) || 4096,
      answerTokens,
      estimate: (messages) => payloadTokens(messages),
      countTokens: (messages) => countPromptTokens(messages, { port: PORT_LLM, requestJson }),
      log: (message) => console.log(`  [chat] ${message}`),
    });

    const requestData = JSON.stringify({
      model: llmSettings.model || "local-model",
      messages: fittedMessages,
      temperature: Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : 0.7,
      max_tokens: Math.max(1, Math.min(LLM_MAX_ANSWER_TOKENS, Number(body.max_tokens) || Number(body.maxTokens) || 1024)),
      stream: isStream,
      // New sampling parameters
      top_p: Number.isFinite(Number(body.top_p)) ? Number(body.top_p) : 0.95,
      top_k: Number.isFinite(Number(body.top_k)) ? Number(body.top_k) : 40,
      min_p: Number.isFinite(Number(body.min_p)) ? Number(body.min_p) : 0.05,
      repeat_penalty: Number.isFinite(Number(body.repeat_penalty)) ? Number(body.repeat_penalty) : 1.1,
      frequency_penalty: Number.isFinite(Number(body.frequency_penalty)) ? Number(body.frequency_penalty) : 0.0,
      presence_penalty: Number.isFinite(Number(body.presence_penalty)) ? Number(body.presence_penalty) : 0.0,
      seed: Number.isInteger(Number(body.seed)) ? Number(body.seed) : undefined,
      stop: Array.isArray(body.stop) ? body.stop : (body.stop ? [body.stop] : undefined),
      // Native function-calling (Path B). llama-server honours the `tools`
      // array only when it was started with --jinja (llmSettings.toolCalling);
      // without the flag the request is accepted and answered in prose, so this
      // is safe either way, but gating keeps the payload honest. When tools are
      // present, response_format is dropped: tool-calling and a JSON response
      // schema are different modes and llama.cpp does not combine them.
      ...(llmSettings.toolCalling === true && Array.isArray(body.tools) && body.tools.length > 0
        ? {
            tools: body.tools,
            ...(body.tool_choice ? { tool_choice: body.tool_choice } : {}),
          }
        : {
            response_format: normalizeLlmResponseFormatCandidate(body.response_format, body.responseFormat),
          }),
    });

    if (isStream) {
      await withLlmSlot("chat stream", () => new Promise((releaseStream) => {
      const clientReq = http.request({
        hostname: "127.0.0.1",
        port: PORT_LLM,
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(requestData),
        },
        agent: llmHttpAgent,  // ✅ HTTP keep-alive: eliminates TCP handshake per turn
      }, (clientRes) => {
        if (clientRes.statusCode < 200 || clientRes.statusCode >= 300) {
          let errorBody = "";
          clientRes.setEncoding("utf8");
          clientRes.on("data", (chunk) => { errorBody += chunk; });
          clientRes.on("end", async () => {
            let message = `Text backend returned HTTP ${clientRes.statusCode}`;
            try {
              message = JSON.parse(errorBody || "{}").error?.message || message;
            } catch (_) {}

            if (isOomError(message) && retryCount === 0) {
              releaseStream();
              try {
                await retryLowerContext();
                return doLlmChat(req, res, body, retryCount + 1);
              } catch (retryErr) {
                console.error("Failed OOM recovery retry:", retryErr);
              }
            }
            json(res, clientRes.statusCode || 500, { ok: false, error: message });
            releaseStream();
          });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        });
        const socket = res.socket || res.connection;
        socket?.setNoDelay?.(true);
        res.flushHeaders?.();
        if (webAugmentation.webSources.length) {
          res.write(`event: web_sources\ndata: ${JSON.stringify({ sources: webAugmentation.webSources })}\n\n`);
        }
        clientRes.on("data", (chunk) => res.write(chunk));
        clientRes.on("end", () => { res.end(); releaseStream(); });
        clientRes.on("error", (err) => { res.destroy(err); releaseStream(); });
      });

      clientReq.on("error", async (err) => {
        // The browser went away (stop button, closed tab): nothing to report.
        if (res.destroyed || res.writableEnded) {
          releaseStream();
          return;
        }
        console.error("LLM stream request error:", err);
        if (isOomError(err.message) && retryCount === 0) {
          releaseStream();
          try {
            await retryLowerContext();
            return doLlmChat(req, res, body, retryCount + 1);
          } catch (retryErr) {
            console.error("Failed OOM recovery retry:", retryErr);
          }
        }
        const friendlyError = isConnectionLossError(err?.message) || !(await isLlmPortAlive())
          ? await describeStreamFailure(err)
          : (err?.message || "The text model did not respond.");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: friendlyError }));
        } else {
          res.end();
        }
        releaseStream();
      });

      clientReq.write(requestData);
      clientReq.end();
      res.on("close", () => {
        if (!res.writableEnded && !clientReq.destroyed) clientReq.destroy();
      });
      }));
      return;
    } else {
      try {
        const result = await withLlmSlot("chat request", () =>
          requestJson(`http://127.0.0.1:${PORT_LLM}/v1/chat/completions`, JSON.parse(requestData), 300000));
        if (webAugmentation.webSources.length) {
          result.web_sources = webAugmentation.webSources;
        }
        return json(res, 200, result);
      } catch (err) {
        if (isOomError(err.message) && retryCount === 0) {
          try {
            await retryLowerContext();
            return doLlmChat(req, res, body, retryCount + 1);
          } catch (retryErr) {
            console.error("Failed OOM recovery retry:", retryErr);
          }
        }
        throw err;
      }
    }
  } catch (err) {
    return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
  }
}

function getLlmRuntimeStats() {
  const benchmarks = getPersistedLlmBenchmarks();
  return {
    ok: true,
    ready: llmReady,
    running: llmProc !== null,
    selectedBackend: getLlmBackendProbe().selected,
    settings: llmSettings,
    modelSettings: getPersistedLlmModelSettings(),
    benchmarks: (benchmarks.results || []).slice(0, 20),
  };
}

async function benchmarkLlmBackend(model, backend, baseSettings = {}) {
  const prompt = String(baseSettings.prompt || "Reply with one short sentence about local AI performance.");
  const startedAt = Date.now();
  await startLlmWithBackend({
    ...baseSettings,
    model,
    contextSize: Math.min(2048, Number(baseSettings.contextSize) || 2048),
    gpuLayers: Number.isFinite(Number(baseSettings.gpuLayers)) ? Number(baseSettings.gpuLayers) : -1,
    enableThinking: false,
  }, backend);

  const result = await requestJson(`http://127.0.0.1:${PORT_LLM}/v1/chat/completions`, {
    model: llmSettings.model || "local-model",
    messages: [
      { role: "system", content: "You are a concise local benchmark assistant." },
      { role: "user", content: prompt },
    ],
    temperature: 0.2,
    max_tokens: 64,
    stream: false,
  }, 180000);
  const finishedAt = Date.now();
  const timings = result.timings || {};
  return {
    backendKey: backend.key,
    backendMode: llmSettings.backendMode || backend.mode,
    backendBinary: llmSettings.backendBinary || path.basename(backend.path),
    model,
    ok: true,
    total_ms: finishedAt - startedAt,
    prompt_ms: Number(timings.prompt_ms) || null,
    predicted_ms: Number(timings.predicted_ms) || null,
    predicted_n: Number(timings.predicted_n) || null,
    predicted_per_second: Number(timings.predicted_per_second) || null,
    prompt_per_second: Number(timings.prompt_per_second) || null,
  };
}

async function benchmarkLlmModel(settings = {}) {
  const filename = path.basename(String(settings.model || llmSettings.model || ""));
  const modelPath = path.join(LLM_MODELS, filename);
  if (!filename || !pathInside(modelPath, LLM_MODELS) || !fs.existsSync(modelPath)) {
    throw clientError("Select a downloaded GGUF text model before benchmarking.");
  }

  const previous = {
    ready: llmReady,
    model: llmSettings.model,
    settings: { ...llmSettings },
  };
  const requestedBackends = Array.isArray(settings.backends)
    ? settings.backends.map((item) => String(item).toLowerCase())
    : [];
  const candidates = getLlmBackendCandidates()
    .filter((backend) => backend.key !== "cpu" || settings.includeCpu !== false)
    .filter((backend) => requestedBackends.length === 0 || requestedBackends.includes(backend.key));

  if (candidates.length === 0) {
    throw new Error("No available text backends were detected for benchmarking.");
  }

  const results = [];
  for (const backend of candidates) {
    try {
      const result = await benchmarkLlmBackend(filename, backend, settings);
      results.push(recordLlmBenchmark(result));
    } catch (err) {
      results.push(recordLlmBenchmark({
        backendKey: backend.key,
        backendMode: backend.mode,
        backendBinary: path.basename(backend.path),
        model: filename,
        ok: false,
        error: (err.message || String(err)).slice(-800),
      }));
      await killLlm();
    }
  }

  const successful = results
    .filter((item) => item.ok && Number(item.predicted_per_second) > 0)
    .sort((a, b) => Number(b.predicted_per_second) - Number(a.predicted_per_second));
  const winner = successful[0] || null;
  if (winner) {
    updateLlmModelSettings(filename, {
      preferredBackend: winner.backendKey,
      benchmarkWinner: {
        backendMode: winner.backendMode,
        predicted_per_second: winner.predicted_per_second,
        createdAt: winner.createdAt,
      },
    });
  }

  if (previous.ready && previous.model && previous.model === filename && winner) {
    try {
      await startLlm({ ...previous.settings, model: filename, preferredBackend: winner.backendKey });
    } catch (err) {
      console.warn("  [llm] Failed to restore text model after benchmark:", err.message || err);
    }
  }

  return { ok: true, model: filename, winner, results };
}

// ── llmfit Integration ──────────────────────────────────────────────────────────
let cachedLlmfitResults = new Map();

function getHardwareHash() {
  const cpus = os.cpus();
  const gpu = getGpuInfo();
  const ram = os.totalmem();
  return `${cpus.length}-${cpus[0]?.model || 'unknown'}-${gpu.name}-${ram}`;
}

async function getLlmfitRecommendations(useCase = "chat", limit = 10) {
  // useCase reaches the llmfit command line as the value of --use-case, and
  // it comes from the query string. A value that starts with "-" would be
  // read by the child as another option, not as a value. Constrain it to a
  // plain word; anything else falls back to the default rather than failing
  // the request.
  const safeUseCase =
    typeof useCase === "string" && /^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(useCase)
      ? useCase
      : "chat";
  const hardwareHash = getHardwareHash();
  const cacheKey = `${hardwareHash}:${safeUseCase}:${limit}`;
  
  const cached = cachedLlmfitResults.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp) < 3600000) { // 1 hour cache
    return cached.data;
  }
  
  // Try to find llmfit binary
  const llmfitPaths = [
    path.join(ROOT, "app", "tools", "llmfit", osPlatform === "win32" ? "llmfit.exe" : "llmfit"),
    "llmfit", // PATH
  ];
  
  let llmfitPath = null;
  for (const p of llmfitPaths) {
    try {
      if (fs.existsSync(p)) {
        llmfitPath = p;
        break;
      }
      if (osPlatform !== "win32") {
        const whichResult = spawnSync("which", [p], { stdio: "ignore" });
        if (whichResult.status === 0) {
          llmfitPath = p;
          break;
        }
      }
    } catch (_) {}
  }
  
  if (!llmfitPath) return null; // Fallback to tier table
  
  try {
    const result = spawnSync(llmfitPath, [
      "recommend", "--json", "--limit", String(limit),
      "--use-case", safeUseCase, "--force-runtime", "llamacpp"
    ], {
      encoding: "utf8",
      timeout: 8000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    
    if (result.status !== 0) return null;
    
    const data = JSON.parse(result.stdout);
    cachedLlmfitResults.set(cacheKey, { timestamp: Date.now(), data });
    return data;
  } catch (_) {
    return null;
  }
}

  if (req.url === "/api/web-search/config" && req.method === "GET") {
    return json(res, 200, {
      ok: true,
      provider: "duckduckgo",
      providers: [{ key: "duckduckgo", name: "DuckDuckGo", requiresApiKey: false, active: true }],
      cachePath: WEB_SEARCH_CACHE,
      defaults: { resultLimit: 5, fetchLimit: 3, timeFilter: "any" },
    });
  }

  if (req.url === "/api/web-search" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      const result = await comprehensiveWebSearch(body.query || body.q || "", {
        timeFilter: body.timeFilter || body.time_filter || "any",
        resultLimit: body.resultLimit || 5,
        fetchLimit: body.fetchLimit || 3,
        cacheDir: WEB_SEARCH_CACHE,
      });
      return json(res, 200, { ok: true, ...result });
    } catch (err) {
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

/**
 * Work borrows a brain from the cloud, on the endpoint the app actually calls.
 *
 * The chain used to hang off /api/text-runtime/generate-with-recovery, which
 * only PersistentTextChat calls — and PersistentTextChat is lazy imported in
 * App.jsx and never rendered. So the whole cloud path was unreachable: the live
 * chat goes through /api/llm/chat, and assistantMode was never persisted on a
 * conversation, so the gate that read it could never open.
 *
 * Returns false when nothing was written to the response, which means "carry on
 * as though this function did not exist" — no key saved, or every provider
 * failed before producing a word. That is what keeps the local model as the last
 * link: the caller falls through to it with the response untouched. Once a
 * single delta has gone out the headers are committed, so a failure from there
 * is reported to the user instead.
 */
async function routeWorkTurnToCloud(req, res, body, policy = {}) {
  const config = await remoteTextProvider.readConfig();

  // A key or an explicitly connected local bridge — both count as a brain.
  if (!remoteTextProvider.hasCloudBrain(config)) return false;

  const messages = Array.isArray(body.messages) ? body.messages : [];

  const controller = new AbortController();

  req.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  let started = false;

  const head = () => {
    if (started) return;

    started = true;

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
  };

  // The same wire format the local runtime streams, so the reader in
  // streamChatWithLlm needs no idea which side answered.
  const send = (text) => {
    if (!text) return;

    head();

    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    );
  };

  const result = await remoteTextProvider.streamRemoteChain({
    messages,
    temperature: body.temperature,
    topP: body.top_p ?? body.topP,
    maxTokens: body.max_tokens ?? body.maxTokens,
    signal: controller.signal,
    onDelta: send,
    policy,
    onEgress: (entry) => egressLedger.record(entry),
  });

  if (result.content) {
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop" }],
        cloud: { provider: result.providerId, model: result.model },
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();

    return true;
  }

  const summary = (result.failures || [])
    .map((failure) => `${failure.label}: ${failure.message}`)
    .join("\n");

  // Not one word arrived, so the response is still clean. Unless the user has
  // turned the fallback off in Settings, the local model takes the turn exactly
  // as it would have — and nothing is written to say otherwise.
  if (!started && config.useLocalFallback !== false) return false;

  send(
    `\n\n[The cloud providers could not finish this turn.]${summary ? `\n${summary}` : ""}`,
  );
  res.write("data: [DONE]\n\n");
  res.end();

  return true;
}

  if (req.url === "/api/llm/chat" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;

    // Online-first: Work has always been allowed to borrow a free brain, and
    // Chat now is too, unless the owner turns it off, switches on the no-filter
    // lane, or switches on air-gap mode. `cloudDecision` is the single place
    // that says so; a false here means the local path continues untouched.
    const surfacePolicy = onlineSurfaces.policy();
    const cloudDecision = onlineSurfaces.cloudDecision(body.assistantMode);

    if (!cloudDecision.allowed) {
      egressLedger.record({
        surface: "cloud-chain",
        provider: "",
        url: "",
        method: "POST",
        bytes: 0,
        decision: "blocked",
        reason: cloudDecision.reason,
      });
    }

    if (
      cloudDecision.allowed &&
      (await routeWorkTurnToCloud(req, res, body, surfacePolicy))
    ) {
      return;
    }

    if (!llmReady) {
      // The arena may have released the chat model to make room; bring it back
      // instead of making the user reload it by hand.
      const restored = await restoreReleasedMainModel();
      if (!llmReady) {
        return json(res, 409, { ok: false, error: "Load a text model before sending a message." });
      }
      if (restored) {
        console.log("  [llm] restored the chat model that the arena released.");
      }
    }
    noteEngineUsed("text");
    llmRequestsInFlight += 1;
    try {
      await doLlmChat(req, res, body);
    } finally {
      // Counted down before the stamp so a sweep that lands here sees an engine
      // that is free but was just used.
      llmRequestsInFlight -= 1;
      noteEngineUsed("text");
    }
    return;
  }

  // GET /api/llm/recommend — llmfit recommendations
  if (req.url.startsWith("/api/llm/recommend") && req.method === "GET") {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const useCase = url.searchParams.get("useCase") || "chat";
    const limit = Math.min(20, Math.max(1, Number(url.searchParams.get("limit")) || 10));
    const recommendations = await getLlmfitRecommendations(useCase, limit);
    return json(res, 200, { ok: true, recommendations, source: recommendations ? "llmfit" : "fallback" });
  }



  // GET /api/capabilities/image-to-video/status
  // LUKE_AI_IMAGE_TO_VIDEO_RUNTIME_CAPABILITY_API_V2
  if (
    req.url === "/api/capabilities/image-to-video/runtime" &&
    req.method === "GET"
  ) {
    try {
      const runtimeCapabilityManager =
        new ImageToVideoRuntimeCapabilityManager({
          root: ROOT,
        });

      return json(res, 200, {
        ok: true,
        runtime:
          runtimeCapabilityManager
            .getStatus(),
      });
    } catch (error) {
      return json(res, error.statusCode || 500,
        {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );
    }
  }

  if (req.url === "/api/capabilities/image-to-video/status" && req.method === "GET") {
    const runtimeDir = path.join(ROOT, "app", "runtimes", "image-to-video");
    const installedPath = path.join(runtimeDir, "installed.json");
    const statusPath = path.join(runtimeDir, "install-status.json");
    const venvPythonPath =
      process.platform === "win32"
        ? path.join(runtimeDir, "venv", "Scripts", "python.exe")
        : path.join(runtimeDir, "venv", "bin", "python");

    // The record files describe the install as it happened on whichever
    // computer wrote them. A checkout that was installed elsewhere carries
    // those records into every clone, so they can explain but never decide:
    // the filesystem on this machine decides.
    const runtimePresent = fs.existsSync(venvPythonPath);

    let record = {};
    try {
      if (fs.existsSync(statusPath)) {
        record =
          JSON.parse(fs.readFileSync(statusPath, "utf8")) || {};
      }
    } catch (_) {}

    if (record.state === "installing") {
      return json(res, 200, {
        ok: true,
        state: "installing",
        installed: false,
        step: record.step || "",
        message:
          record.message ||
          "Installation is running.",
      });
    }

    if (runtimePresent) {
      const state = {
        state: "ready",
        installed: true,
        step: record.step || "Complete",
        message:
          record.message ||
          "Image-to-Video is installed and ready.",
      };
      try {
        if (fs.existsSync(installedPath)) {
          state.manifest = JSON.parse(
            fs.readFileSync(installedPath, "utf8")
          );
        }
      } catch (_) {}
      return json(res, 200, { ok: true, ...state });
    }

    return json(res, 200, {
      ok: true,
      state: "not-installed",
      installed: false,
      message:
        "Image-to-Video is not installed on this computer.",
      // The record files may still claim an install from another computer;
      // saying so out loud keeps the answer explainable instead of silent.
      ...(record.state
        ? {
            recordedState: record.state,
            staleRecord: true,
          }
        : {}),
    });
  }

  // POST /api/capabilities/image-to-video/install
  if (req.url === "/api/capabilities/image-to-video/install" && req.method === "POST") {
    const body = await readJsonBody(req, res) || {};
    const runtimeDir = path.join(ROOT, "app", "runtimes", "image-to-video");
    const statusPath = path.join(runtimeDir, "install-status.json");
    fs.mkdirSync(runtimeDir, { recursive: true });
    let current = {};
    try { if (fs.existsSync(statusPath)) current = JSON.parse(fs.readFileSync(statusPath, "utf8")); } catch (_) {}
    if (current.state === "installing") return json(res, 202, { ok: true, state: "installing", message: current.message || "Installation is already running." });
    const installer = path.join(ROOT, "scripts", "workers", "install_image_to_video_runtime.py");
    const systemPython = process.platform === "win32" ? "python" : "python3";
    const args = [installer, "--root", ROOT, "--status", statusPath];
    if (body.repair === true) args.push("--repair");
    fs.writeFileSync(statusPath, JSON.stringify({ state: "installing", step: "Starting", message: "Starting Image-to-Video installation…" }, null, 2));
    const child = spawn(systemPython, args, { cwd: ROOT, detached: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const logPath = path.join(runtimeDir, "install.log");
    const log = fs.createWriteStream(logPath, { flags: "a" });
    child.stdout.pipe(log); child.stderr.pipe(log);
    child.on("error", (err) => { try { fs.writeFileSync(statusPath, JSON.stringify({ state:"error", message:`Could not start installer: ${err.message}` }, null, 2)); } catch (_) {} });
    child.on("exit", () => log.end());
    return json(res, 202, { ok: true, state: "installing", message: "Image-to-Video components are being installed." });
  }

  // GET /api/image-to-video/compatibility
  if (req.url === "/api/image-to-video/compatibility" && req.method === "GET") {
    const hw = getHardwareSpecs();
    const apple = process.platform === "darwin" && process.arch === "arm64";
    const ram = Number(hw.ram_total_gb || 0);
    const vram = Number(hw.gpu_vram_gb || hw.vram_total_gb || 0);
    const gpuName = String(hw.gpu_name || "").toLowerCase();
    const cuda = /nvidia|geforce|quadro|tesla|rtx|gtx/.test(gpuName);
    const models = [
      { id: "svd", name: "Stable Video Diffusion", minRamGb: 16, recommendedRamGb: 32, minVramGb: 8, recommendedVramGb: 12, backends: ["CUDA", "Metal (experimental)"] },
      { id: "svd-xt", name: "Stable Video Diffusion XT", minRamGb: 24, recommendedRamGb: 48, minVramGb: 12, recommendedVramGb: 16, backends: ["CUDA", "Metal (experimental)"] },
      { id: "wan-i2v-small", name: "Wan Image-to-Video (small profile)", minRamGb: 32, recommendedRamGb: 64, minVramGb: 16, recommendedVramGb: 24, backends: ["CUDA"] },
      { id: "cogvideox-i2v", name: "CogVideoX Image-to-Video", minRamGb: 32, recommendedRamGb: 64, minVramGb: 16, recommendedVramGb: 24, backends: ["CUDA"] },
    ].map((m) => {
      let status = "blocked", label = "Not supported", reason = "No compatible GPU runtime was detected.";
      const effective = apple ? ram : vram;
      const minimum = apple ? m.minRamGb : m.minVramGb;
      const recommended = apple ? m.recommendedRamGb : m.recommendedVramGb;
      const backendOkay = (apple && m.backends.some(x => x.startsWith("Metal"))) || (cuda && m.backends.includes("CUDA"));
      if (backendOkay && effective >= recommended) { status = "recommended"; label = "Recommended"; reason = `Detected ${effective} GB ${apple ? "unified memory" : "VRAM"}; meets the recommended profile.`; }
      else if (backendOkay && effective >= minimum) { status = "limited"; label = "Supported with limits"; reason = `Meets minimum memory (${minimum} GB), but lower resolution, fewer frames, CPU offload and longer render times may be required.`; }
      else if (backendOkay) { reason = `Compatible GPU detected, but only ${effective} GB memory is available; at least ${minimum} GB is required.`; }
      return { ...m, compatibility: { status, label, reason }, workerReady: ["svd", "svd-xt"].includes(m.id) };
    });
    return json(res, 200, { ok: true, hardware: hw, models });
  }

  // POST /api/image-to-video/generate
  // LUKE_AI_I2V_MAINTENANCE_STATUS_API_V1
  {
    const imageToVideoMaintenanceUrl =
      new URL(
        req.url,
        "http://localhost"
      );

    if (
      imageToVideoMaintenanceUrl.pathname ===
        "/api/image-to-video/maintenance/status" &&
      req.method === "GET"
    ) {
      return json(
        res,
        200,
        {
          ok: true,
          ...getImageToVideoRecoveryStatus(),
        }
      );
    }

    if (
      imageToVideoMaintenanceUrl.pathname ===
        "/api/image-to-video/recovery" &&
      req.method === "GET"
    ) {
      const status =
        getImageToVideoRecoveryStatus();

      return json(
        res,
        200,
        {
          ok: true,
          activeJobs:
            status.activeJobs,
          recoveredJobs:
            status.recoveredJobs,
          summary:
            status.summary,
        }
      );
    }
  }

  // LUKE_AI_I2V_BATCH_CONTROLS_API_V1
  {
    const batchControlUrl =
      new URL(
        req.url,
        "http://localhost"
      );

    const match =
      batchControlUrl.pathname
        .match(
          /^\/api\/image-to-video\/batches\/([^/]+)\/(pause|resume|cancel|retry-failed)$/
        );

    if (
      match &&
      req.method === "POST"
    ) {
      const batchId =
        decodeURIComponent(
          match[1]
        );

      const action =
        match[2];

      const manager =
        getImageToVideoJobManager();

      if (
        action === "pause"
      ) {
        return json(
          res,
          200,
          {
            ok: true,
            ...manager.pauseBatch(
              batchId
            ),
          }
        );
      }

      if (
        action === "resume"
      ) {
        const result =
          manager.resumeBatch(
            batchId
          );

        // The runner is reached through its getter. The bare name
        // `imageToVideoProcessRunner` was never declared, and this cannot be
        // made safe by `typeof`: optional chaining evaluates its base first,
        // so `typeof imageToVideoProcessRunner?.drainQueue` throws
        // ReferenceError instead of yielding "undefined". Every resume failed.
        const processRunner =
          getImageToVideoProcessRunner();

        if (
          typeof processRunner
            ?.drainQueue ===
          "function"
        ) {
          processRunner
            .drainQueue();
        }

        return json(
          res,
          200,
          {
            ok: true,
            ...result,
          }
        );
      }

      if (
        action === "cancel"
      ) {
        const jobs =
          manager.getBatchJobs(
            batchId
          );

        let cancelled = 0;

        for (const job of jobs) {
          if (
            [
              "queued",
              "paused",
            ].includes(
              job.state
            )
          ) {
            manager.skipJob(
              job.id
            );

            cancelled += 1;
          }
        }

        return json(
          res,
          200,
          {
            ok: true,
            batchId,
            cancelled,
            runningPreserved:
              jobs.filter(
                (job) =>
                  job.state ===
                  "running"
              ).length,
          }
        );
      }

      if (
        action ===
        "retry-failed"
      ) {
        const jobs =
          manager.getBatchJobs(
            batchId
          );

        const retryable =
          jobs.filter(
            (job) =>
              [
                "failed",
                "cancelled",
              ].includes(
                job.state
              )
          );

        return json(
          res,
          200,
          {
            ok: true,
            batchId,
            retryableJobIds:
              retryable.map(
                (job) =>
                  job.id
              ),
          }
        );
      }
    }

    const skipMatch =
      batchControlUrl.pathname
        .match(
          /^\/api\/image-to-video\/batches\/([^/]+)\/jobs\/([^/]+)\/skip$/
        );

    if (
      skipMatch &&
      req.method === "POST"
    ) {
      const manager =
        getImageToVideoJobManager();

      const batchId =
        decodeURIComponent(
          skipMatch[1]
        );

      const jobId =
        decodeURIComponent(
          skipMatch[2]
        );

      const job =
        manager.getJob(
          jobId
        );

      if (
        !job ||
        job?.payload
          ?.batchId !==
        batchId
      ) {
        return json(
          res,
          404,
          {
            ok: false,
            error:
              "Batch job not found.",
          }
        );
      }

      return json(
        res,
        200,
        {
          ok: true,
          job:
            manager.skipJob(
              jobId
            ),
        }
      );
    }
  }

  // LUKE_AI_REFERENCE_UPLOAD_API_V1
  if (
    req.method === "POST" &&
    req.url === "/api/references/upload"
  ) {
    try {
      const body =
        await readJsonBody(
          req
        );

      const dataUrl =
        String(
          body?.dataUrl || ""
        );

      const match =
        dataUrl.match(
          /^data:([^;]+);base64,(.+)$/
        );

      if (!match) {
        return json(
          res,
          400,
          {
            ok: false,
            error:
              "Invalid reference data URL.",
          }
        );
      }

      const mimeType =
        match[1];

      const extensionMap = {
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/webp": ".webp",
      };

      const extension =
        extensionMap[
          mimeType
        ];

      if (!extension) {
        return json(
          res,
          400,
          {
            ok: false,
            error:
              "Unsupported reference image type.",
          }
        );
      }

      const buffer =
        Buffer.from(
          match[2],
          "base64"
        );

      if (
        buffer.length < 1
      ) {
        return json(
          res,
          400,
          {
            ok: false,
            error:
              "Empty reference image.",
          }
        );
      }

      const digest =
        crypto
          .createHash("sha256")
          .update(buffer)
          .digest("hex")
          .slice(0, 24);

      const outputDir =
        REFERENCE_OUTPUTS;

      fs.mkdirSync(
        outputDir,
        {
          recursive: true,
        }
      );

      const outputPath =
        path.join(
          outputDir,
          `ref-${digest}${extension}`
        );

      if (
        !fs.existsSync(
          outputPath
        )
      ) {
        fs.writeFileSync(
          outputPath,
          buffer
        );
      }

      const stat =
        fs.statSync(
          outputPath
        );

      const registry =
        getLukeAssetRegistry();

      const referenceType =
        String(
          body?.referenceType ||
          "generic"
        )
          .trim()
          .toLowerCase();

      const weightRaw =
        Number(
          body?.referenceWeight
        );

      const referenceWeight =
        Number.isFinite(
          weightRaw
        )
          ? Math.max(
              0.2,
              Math.min(
                1,
                weightRaw
              )
            )
          : 0.85;

      const asset =
        registry.upsertByPath({
          type:
            "reference",

          existingPath:
            outputPath,

          storageProviderId:
            body?.storageProviderId ||
            "local",

          tags:
            Array.isArray(
              body?.tags
            )
              ? body.tags
              : [],

          favorite:
            Boolean(
              body?.favorite
            ),

          pinned:
            Boolean(
              body?.pinned
            ),

          project:
            body?.project ||
            null,

          campaign:
            body?.campaign ||
            null,

          metadata: {
            referenceType,
            referenceWeight,

            referenceLock:
              body?.referenceLock !==
              false,

            originalName:
              body?.originalName ||
              null,

            mimeType,

            source:
              "upload",

            sizeBytes:
              stat.size,

            sha256:
              digest,
          },
        });

      return json(
        res,
        201,
        {
          ok: true,
          asset,

          reference: {
            assetId:
              asset.assetId,

            existingPath:
              asset.existingPath,

            referenceType,

            referenceWeight,

            referenceLock:
              body?.referenceLock !==
              false,

            originalName:
              body?.originalName ||
              null,

            mimeType,
          },
        }
      );

    } catch (error) {
      return json(res, error.statusCode || 500,
        {
          ok: false,
          error:
            error?.message ||
            "Reference upload failed.",
        }
      );
    }
  }

  // LUKE_AI_ASSET_REGISTRY_API_V1
  {
    const assetUrl =
      new URL(
        req.url,
        "http://localhost"
      );

    if (
      assetUrl.pathname ===
        "/api/assets" &&
      req.method === "GET"
    ) {
      const registry =
        getLukeAssetRegistry();

      return json(
        res,
        200,
        {
          ok: true,

          assets:
            registry.list({
              type:
                assetUrl.searchParams
                  .get("type") ||
                undefined,

              project:
                assetUrl.searchParams
                  .get("project") ||
                undefined,

              campaign:
                assetUrl.searchParams
                  .get("campaign") ||
                undefined,

              tag:
                assetUrl.searchParams
                  .get("tag") ||
                undefined,

              favorite:
                assetUrl.searchParams
                  .get("favorite") ===
                "true"
                  ? true
                  : undefined,
            }),
        }
      );
    }

    if (
      assetUrl.pathname ===
        "/api/assets" &&
      req.method === "POST"
    ) {
      try {
        const body =
          await readJsonBody(
            req
          );

        const registry =
          getLukeAssetRegistry();

        return json(
          res,
          201,
          {
            ok: true,

            asset:
              registry.create(
                body || {}
              ),
          }
        );
      } catch (error) {
        return json(res, error.statusCode || 400, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const assetMatch =
      assetUrl.pathname
        .match(
          /^\/api\/assets\/([^/]+)$/
        );

    if (
      assetMatch &&
      req.method === "GET"
    ) {
      const registry =
        getLukeAssetRegistry();

      const asset =
        registry.get(
          decodeURIComponent(
            assetMatch[1]
          )
        );

      if (!asset) {
        return json(
          res,
          404,
          {
            ok: false,
            error:
              "Asset not found.",
          }
        );
      }

      return json(
        res,
        200,
        {
          ok: true,
          asset,
        }
      );
    }

    if (
      assetMatch &&
      req.method === "PATCH"
    ) {
      const body =
        await readJsonBody(
          req
        );

      const registry =
        getLukeAssetRegistry();

      try {
        return json(
          res,
          200,
          {
            ok: true,

            asset:
              registry.update(
                decodeURIComponent(
                  assetMatch[1]
                ),
                body || {}
              ),
          }
        );
      } catch (error) {
        return json(
          res,
          404,
          {
            ok: false,
            error:
              error.message,
          }
        );
      }
    }

    if (
      assetMatch &&
      req.method === "DELETE"
    ) {
      const registry =
        getLukeAssetRegistry();

      const removed =
        registry.remove(
          decodeURIComponent(
            assetMatch[1]
          )
        );

      return json(
        res,
        removed
          ? 200
          : 404,
        {
          ok:
            removed,
        }
      );
    }
  }

  // LUKE_AI_I2V_JOB_API_V1
  {
    const imageToVideoJobUrl =
      new URL(
        req.url,
        "http://localhost"
      );

    const imageToVideoJobPath =
      imageToVideoJobUrl.pathname;

    if (
      imageToVideoJobPath ===
        "/api/image-to-video/jobs" &&
      req.method === "POST"
    ) {
      try {
        const body =
          await readImageToVideoJobBody(
            req
          );

        const payload =
          body?.payload &&
          typeof body.payload ===
            "object" &&
          !Array.isArray(
            body.payload
          )
            ? body.payload
            : body;

        if (
          !payload ||
          typeof payload !==
            "object" ||
          Array.isArray(payload) ||
          Object.keys(payload)
            .length === 0
        ) {
          return json(
            res,
            400,
            {
              ok: false,
              error:
                "Image-to-Video generation payload is required.",
            }
          );
        }

        const manager =
          getImageToVideoJobManager();

        const job =
          manager.createJob({
            payload,
          });

        try {
          const prepared =
            prepareImageToVideoJobExecution(
              payload,
              job.id
            );

          getImageToVideoProcessRunner()
            .startPreparedJob(
              job.id,
              {
                args:
                  prepared.workerArgs,

                output: {
                  videoUrl:
                    prepared.outputRelative,

                  output:
                    prepared.outputRelative,

                  modelId:
                    prepared.modelId,
                },
              }
            );

        } catch (error) {
          manager.failJob(
            job.id,
            {
              code:
                error?.code ||
                "JOB_PREPARATION_FAILED",

              message:
                error instanceof Error
                  ? error.message
                  : String(error),
            }
          );
        }

        const startedJob =
          manager.getJob(
            job.id
          );

        // LUKE_AI_I2V_JOB_EXECUTION_CREATE_V2
        return json(
          res,
          202,
          {
            ok: true,
            job:
              startedJob,
          }
        );

      } catch (error) {
        return json(
          res,
          error.statusCode || 500,
          {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : String(error),
          }
        );
      }
    }

    if (
      imageToVideoJobPath ===
        "/api/image-to-video/jobs" &&
      req.method === "GET"
    ) {
      try {
        const manager =
          getImageToVideoJobManager();

        const state =
          imageToVideoJobUrl
            .searchParams
            .get("state");

        const limit =
          imageToVideoJobUrl
            .searchParams
            .get("limit");

        return json(
          res,
          200,
          {
            ok: true,
            jobs:
              manager.listJobs({
                state:
                  state || null,
                limit:
                  limit || 50,
              }),
            summary:
              manager.getSummary(),
          }
        );

      } catch (error) {
        return json(res, error.statusCode || 500,
          {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : String(error),
          }
        );
      }
    }

    if (
      imageToVideoJobPath ===
        "/api/image-to-video/jobs/summary" &&
      req.method === "GET"
    ) {
      try {
        const manager =
          getImageToVideoJobManager();

        return json(
          res,
          200,
          {
            ok: true,
            summary:
              manager.getSummary(),
          }
        );

      } catch (error) {
        return json(res, error.statusCode || 500,
          {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : String(error),
          }
        );
      }
    }

    const imageToVideoJobMatch =
      imageToVideoJobPath.match(
        /^\/api\/image-to-video\/jobs\/([^/]+)(?:\/(cancel|retry))?$/
      );

    if (imageToVideoJobMatch) {
      const jobId =
        decodeURIComponent(
          imageToVideoJobMatch[1]
        );

      const action =
        imageToVideoJobMatch[2] ||
        null;

      if (
        action === null &&
        req.method === "GET"
      ) {
        const manager =
          getImageToVideoJobManager();

        const job =
          manager.getJob(
            jobId
          );

        if (!job) {
          return json(
            res,
            404,
            {
              ok: false,
              error:
                "Image-to-Video job not found.",
            }
          );
        }

        return json(
          res,
          200,
          {
            ok: true,
            job,
          }
        );
      }

      if (
        action === "cancel" &&
        req.method === "POST"
      ) {
        try {
          const manager =
            getImageToVideoJobManager();

          const job =
            manager.cancelJob(
              jobId
            );

          return json(
            res,
            200,
            {
              ok: true,
              job,
            }
          );

        } catch (error) {
          return json(
            res,
            error.statusCode || 409,
            {
              ok: false,
              error:
                error instanceof Error
                  ? error.message
                  : String(error),
            }
          );
        }
      }

      if (
        action === "retry" &&
        req.method === "POST"
      ) {
        try {
          const manager =
            getImageToVideoJobManager();

          const job =
            manager.retryJob(
              jobId
            );

          try {
            const prepared =
              prepareImageToVideoJobExecution(
                job.payload,
                job.id
              );

            getImageToVideoProcessRunner()
              .startPreparedJob(
                job.id,
                {
                  args:
                    prepared.workerArgs,

                  output: {
                    videoUrl:
                      prepared.outputRelative,

                    output:
                      prepared.outputRelative,

                    modelId:
                      prepared.modelId,
                  },
                }
              );

          } catch (error) {
            manager.failJob(
              job.id,
              {
                code:
                  error?.code ||
                  "JOB_RETRY_PREPARATION_FAILED",

                message:
                  error instanceof Error
                    ? error.message
                    : String(error),
              }
            );
          }

          const startedJob =
            manager.getJob(
              job.id
            );

          // LUKE_AI_I2V_JOB_EXECUTION_RETRY_V2
          return json(
            res,
            202,
            {
              ok: true,
              job:
                startedJob,
            }
          );

        } catch (error) {
          return json(
            res,
            error.statusCode || 409,
            {
              ok: false,
              error:
                error instanceof Error
                  ? error.message
                  : String(error),
            }
          );
        }
      }
    }
  }

  // LUKE_AI_I2V_JOB_PREPARATION_V2
function prepareImageToVideoJobExecution(
  body,
  jobId
) {
  let modelId =
    String(
      body.modelId || ""
    );

  const imageDataUrl =
    String(
      body.imageDataUrl || ""
    );

  const references =
    Array.isArray(
      body.references
    )
      ? body.references.slice(
          0,
          8
        )
      : [];

  const automaticMatch =
    body.automaticMatch === true;

  if (
    modelId === "auto"
  ) {
    const hw =
      getHardwareSpecs();

    const apple =
      process.platform === "darwin" &&
      process.arch === "arm64";

    const ram =
      Number(
        hw.ram_total_gb || 0
      );

    const vram =
      Number(
        hw.gpu_vram_gb ||
        hw.vram_total_gb ||
        0
      );

    modelId =
      (
        apple
          ? ram >= 48
          : vram >= 16
      )
        ? "svd-xt"
        : "svd";
  }

  if (
    !imageDataUrl.startsWith(
      "data:image/"
    )
  ) {
    const error =
      new Error(
        "A valid source image is required."
      );

    error.statusCode = 400;
    throw error;
  }

  if (
    ![
      "svd",
      "svd-xt",
    ].includes(
      modelId
    )
  ) {
    const error =
      new Error(
        "This model is shown for compatibility planning, but its verified local worker adapter is not installed yet."
      );

    error.statusCode = 400;
    throw error;
  }

  const match =
    imageDataUrl.match(
      /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/
    );

  if (!match) {
    const error =
      new Error(
        "Unsupported image encoding."
      );

    error.statusCode = 400;
    throw error;
  }

  const safeJobId =
    String(
      jobId || ""
    ).replace(
      /[^a-zA-Z0-9._-]/g,
      "-"
    );

  if (!safeJobId) {
    throw new Error(
      "A valid Image-to-Video job ID is required."
    );
  }

  const inputDir =
    path.join(
      ROOT,
      "app",
      "cache",
      "image-to-video"
    );

  const outputDir =
    path.join(
      ROOT,
      "app",
      "outputs",
      "video"
    );

  fs.mkdirSync(
    inputDir,
    {
      recursive: true,
    }
  );

  fs.mkdirSync(
    outputDir,
    {
      recursive: true,
    }
  );

  const inputPath =
    path.join(
      inputDir,
      safeJobId + ".png"
    );

  const outputPath =
    path.join(
      outputDir,
      safeJobId + ".mp4"
    );

  fs.writeFileSync(
    inputPath,
    Buffer.from(
      match[1],
      "base64"
    )
  );

  const referenceDir =
    path.join(
      inputDir,
      safeJobId +
        "-references"
    );

  fs.mkdirSync(
    referenceDir,
    {
      recursive: true,
    }
  );

  const referenceManifest =
    [];

  for (
    let i = 0;
    i <
    references.length;
    i += 1
  ) {
    const ref =
      references[i] || {};

    const refMatch =
      String(
        ref.dataUrl || ""
      ).match(
        /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/
      );

    if (!refMatch) {
      continue;
    }

    const refPath =
      path.join(
        referenceDir,
        `ref-${i}.png`
      );

    fs.writeFileSync(
      refPath,
      Buffer.from(
        refMatch[1],
        "base64"
      )
    );

    referenceManifest.push({
      path:
        refPath,

      type:
        automaticMatch
          ? "auto"
          : String(
              ref.type ||
              "product"
            ),

      weight:
        automaticMatch
          ? 1
          : Math.max(
              0.2,
              Math.min(
                1,
                Number(
                  ref.weight
                ) ||
                0.85
              )
            ),
    });
  }

  const manifestPath =
    path.join(
      referenceDir,
      "manifest.json"
    );

  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      referenceManifest,
      null,
      2
    )
  );

  const seconds =
    Math.max(
      2,
      Math.min(
          15,
        Number(
          body.seconds
        ) ||
        5
      )
    );

  return {
    modelId,

    inputPath,

    outputPath,

    outputRelative:
      path.relative(
        ROOT,
        outputPath
      ),

    workerArgs: [
      "--model",
      modelId,

      "--image",
      inputPath,

      "--output",
      outputPath,

      "--prompt",
      String(
        body.prompt || ""
      ),

      "--seconds",
      String(
        seconds
      ),

      "--references",
      manifestPath,

      "--reference-lock",
      body.referenceLock ===
        false
        ? "0"
        : "1",

      "--automatic-match",
      automaticMatch
        ? "1"
        : "0",
    ],
  };
}

  // LUKE_AI_I2V_DURATION_15_BACKEND_V1

if (req.url === "/api/image-to-video/generate" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return;
      let modelId = String(body.modelId || "");
      const imageDataUrl = String(body.imageDataUrl || "");
      const references = Array.isArray(body.references) ? body.references.slice(0, 8) : [];
      const automaticMatch = body.automaticMatch === true;
      if (modelId === "auto") {
        const hw = getHardwareSpecs();
        const apple = process.platform === "darwin" && process.arch === "arm64";
        const ram = Number(hw.ram_total_gb || 0);
        const vram = Number(hw.gpu_vram_gb || hw.vram_total_gb || 0);
        modelId = (apple ? ram >= 48 : vram >= 16) ? "svd-xt" : "svd";
      }
      if (!imageDataUrl.startsWith("data:image/")) return json(res, 400, { ok: false, error: "A valid source image is required." });
      if (!["svd", "svd-xt"].includes(modelId)) return json(res, 400, { ok: false, error: "This model is shown for compatibility planning, but its verified local worker adapter is not installed yet." });
      const match = imageDataUrl.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
      if (!match) return json(res, 400, { ok: false, error: "Unsupported image encoding." });
      const jobId = `i2v-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const inputDir = path.join(ROOT, "app", "cache", "image-to-video");
      const outputDir = path.join(ROOT, "app", "outputs", "video");
      fs.mkdirSync(inputDir, { recursive: true }); fs.mkdirSync(outputDir, { recursive: true });
      const inputPath = path.join(inputDir, `${jobId}.png`);
      const outputPath = path.join(outputDir, `${jobId}.mp4`);
      fs.writeFileSync(inputPath, Buffer.from(match[1], "base64"));
      const referenceDir = path.join(inputDir, jobId + "-references");
      fs.mkdirSync(referenceDir, { recursive: true });
      const referenceManifest = [];
      for (let i = 0; i < references.length; i++) {
        const ref = references[i] || {};
        const refMatch = String(ref.dataUrl || "").match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
        if (!refMatch) continue;
        const refPath = path.join(referenceDir, `ref-${i}.png`);
        fs.writeFileSync(refPath, Buffer.from(refMatch[1], "base64"));
        referenceManifest.push({ path: refPath, type: automaticMatch ? "auto" : String(ref.type || "product"), weight: automaticMatch ? 1 : Math.max(0.2, Math.min(1, Number(ref.weight) || 0.85)) });
      }
      const manifestPath = path.join(referenceDir, "manifest.json");
      fs.writeFileSync(manifestPath, JSON.stringify(referenceManifest, null, 2));
      const worker = path.join(ROOT, "scripts", "workers", "image_to_video_worker.py");
      const runtimePython = path.join(ROOT, "app", "runtimes", "image-to-video", "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
      if (!fs.existsSync(runtimePython)) return json(res, 409, { ok: false, code: "I2V_NOT_INSTALLED", error: "Image-to-Video is not installed yet. Use the Install button in Image-to-Video." });
      const result = spawnSync(runtimePython, [worker, "--model", modelId, "--image", inputPath, "--output", outputPath, "--prompt", String(body.prompt || ""), "--seconds", String(Math.max(2, Math.min(10, Number(body.seconds) || 5))), "--references", manifestPath, "--reference-lock", body.referenceLock === false ? "0" : "1", "--automatic-match", automaticMatch ? "1" : "0"], { encoding: "utf8", timeout: 60 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 });
      // The catch binding used to be `_`, and the error return below read
      // `_.statusCode`. That binding only exists inside the catch block, so
      // every worker failure threw ReferenceError instead of reporting why it
      // failed - the user saw "_ is not defined" and the worker's own stderr
      // was discarded. There is no HTTP status on a spawn error to read anyway.
      let parsed = null; try { parsed = JSON.parse(String(result.stdout || "").trim().split(/\r?\n/).pop()); } catch { parsed = null; }
      if (result.error || result.status !== 0 || !parsed?.ok) return json(res, 500, { ok: false, error: parsed?.error || String(result.stderr || result.error?.message || "Image-to-video worker failed.") });
      // LUKE_AI_I2V_VIDEO_ASSET_REGISTRATION_V1
      try {
        if (
          fs.existsSync(
            outputPath
          )
        ) {
          const outputStat =
            fs.statSync(
              outputPath
            );

          if (
            outputStat.isFile()
          ) {
            const normalizedSeconds =
              Math.max(
                2,
                Math.min(
                  10,
                  Number(
                    body.seconds
                  ) || 5
                )
              );

            const registry =
              getLukeAssetRegistry();

            registry.upsertByPath({
              type:
                "video",

              // LUKE_AI_I2V_VIDEO_RELATIONSHIPS_V1
              derivedFrom:
                body.sourceAssetId
                  ? [
                      String(
                        body.sourceAssetId
                      ),
                    ]
                  : [],

              references:
                Array.isArray(
                  body.referenceAssetIds
                )
                  ? body.referenceAssetIds
                      .map(
                        (assetId) =>
                          String(
                            assetId || ""
                          ).trim()
                      )
                      .filter(Boolean)
                  : [],

              relations: [
                ...(
                  body.sourceAssetId
                    ? [
                        {
                          assetId:
                            String(
                              body.sourceAssetId
                            ),

                          relation:
                            "derived_from",
                        },
                      ]
                    : []
                ),

                ...(
                  Array.isArray(
                    body.referenceAssetIds
                  )
                    ? body.referenceAssetIds
                        .map(
                          (assetId) =>
                            String(
                              assetId || ""
                            ).trim()
                        )
                        .filter(Boolean)
                        .map(
                          (assetId) => ({
                            assetId,
                            relation:
                              "reference",
                          })
                        )
                    : []
                ),
              ],


              existingPath:
                outputPath,

              storageProviderId:
                body.storageProviderId ||
                "local",

              sourcePrompt:
                String(
                  body.prompt || ""
                ) || null,

              sourceModel:
                modelId ||
                null,

              project:
                body.project ||
                null,

              campaign:
                body.campaign ||
                null,

              metadata: {
                registrationSource:
                  "image-to-video-success",

                jobId,

                outputRelative:
                  path.relative(
                    ROOT,
                    outputPath
                  ),

                videoUrl:
                  path.relative(
                    ROOT,
                    outputPath
                  ),

                sizeBytes:
                  outputStat.size,

                seconds:
                  normalizedSeconds,

                batchId:
                  body.batchId ||
                  null,

                batchIndex:
                  body.batchIndex ??
                  null,

                batchSize:
                  body.batchSize ??
                  null,

                referenceLock:
                  body.referenceLock !==
                  false,

                automaticMatch:
                  automaticMatch ===
                  true,

                referenceCount:
                  referenceManifest.length,
              },
            });
          }
        }
      } catch (error) {
        console.warn(
          "[assets] Completed I2V registration skipped:",
          error?.message ||
            error
        );
      }

      return json(res, 200, { ok: true, output: path.relative(ROOT, outputPath), message: `Video saved to ${path.relative(ROOT, outputPath)}` });
    } catch (err) { return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) }); }
  }

  // GET /api/hardware-specs
  if (req.url === "/api/hardware-specs" && req.method === "GET") {
    return json(res, 200, getHardwareSpecs());
  }

  // POST /api/llm/performance-plan — the settings this machine should use
  if (req.url === "/api/llm/performance-plan" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const specs = getHardwareSpecs();
      // The server is the only part of this app that knows which backend the
      // machine will really use, and callers were passing `isGpuMode: true` as a
      // guess — including on Macs where Metal had failed validation and every
      // model runs on the CPU. An explicit value still wins, for the callers
      // that legitimately know better; otherwise the default backend decides.
      const requested = typeof body.isGpuMode === "boolean" ? body.isGpuMode : null;
      let detectedGpuMode = false;
      try {
        detectedGpuMode = String(getBackendOptions().defaultBackendType || "cpu") !== "cpu";
      } catch (_) {}
      const isGpuMode = requested === null ? detectedGpuMode : requested;
      const modelSizeGb = Number(body.modelSizeGb) || 0;
      const recommended = planRuntimeSettings({
        cpuCores: specs.cpu_cores_physical || specs.cpu_cores_logical || 4,
        appleSilicon: /apple|darwin/.test(String(specs.cpu_name || "")) && osPlatform === "darwin",
        isGpuMode,
        systemRamGb: specs.ram_total_gb || 8,
        modelSizeGb,
      });
      const draft = planDraftSettings({
        systemRamGb: specs.ram_total_gb || 8,
        modelSizeGb,
        draftModelSizeGb: Number(body.draftModelSizeGb) || 0,
        contextTokens: Number(body.contextTokens) || 0,
        kvBytesPerToken: Number(body.kvBytesPerToken) || 0,
        isGpuMode,
      });
      return json(res, 200, {
        ok: true,
        hardware: {
          cpu: specs.cpu_name,
          coresPhysical: specs.cpu_cores_physical,
          coresLogical: specs.cpu_cores_logical,
          ramGb: specs.ram_total_gb,
          gpu: specs.gpu_name,
          tier: specs.tier,
        },
        // Which mode the numbers above were planned for, and who decided: so a
        // card can print "planned for this machine's CPU" instead of implying
        // the GPU picked them.
        isGpuMode,
        gpuModeSource: requested === null ? "detected" : "requested",
        recommended,
        draft,
      });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  // POST /api/llm/measure — measure the model that is already loaded.
  // (POST /api/llm/benchmark, earlier in this file, loads and benchmarks a
  // model file; this one costs nothing but a few seconds of the running one.)
  if (req.url === "/api/llm/measure" && req.method === "POST") {
    try {
      if (!llmReady || !llmProc) {
        return json(res, 409, { ok: false, error: "Load a text model first, then measure it." });
      }
      // Takes its turn in the same queue as chat, so it never fights a reply.
      const result = await withLlmSlot("speed benchmark", () => benchmarkRunningLlm({ port: PORT_LLM }));
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  // GET|POST /api/model-cache/status — is the model on the internal disk yet?
  //
  // POST is answered as well as GET because that is what the panel sends, and
  // with a GET-only route here it read a 404, kept the cache section empty, and
  // silently ignored the internal-disk choice in its body. Text models *and*
  // image models are listed, so an image model can be cached too.
  if (req.url === "/api/model-cache/status" && (req.method === "GET" || req.method === "POST")) {
    try {
      const body = req.method === "GET" ? {} : await readJsonRequestBody(req);
      const useInternalDisk = body.useInternalDisk === true;
      const listed = cacheableModelPaths();
      const byPath = new Map(listed.map((entry) => [entry.path, entry]));
      const status = await modelCache.cacheStatus(listed.map((entry) => entry.path), { useInternalDisk });
      for (const plan of status.plans || []) {
        const found = byPath.get(plan.source);
        plan.kind = found?.kind || "text";
        plan.label = found?.label || "Model";
        plan.name = found?.name || path.basename(String(plan.source || ""));
      }
      status.internalCacheAvailable = true;
      // The loader looks on the internal disk first, whichever way this switch
      // sits — a copy made while the switch was on is still used after it is
      // turned off. The card below says what the next load will do, and it can
      // only say that honestly if it is told about a copy it is not looking at.
      const internal = useInternalDisk
        ? status
        : await modelCache.cacheStatus(listed.map((entry) => entry.path), { useInternalDisk: true });
      status.internalDiskCache = {
        cachedGb: internal.cachedGb,
        cachedBytes: internal.cachedBytes,
        sources: (internal.plans || [])
          .filter((plan) => plan.cached)
          .map((plan) => path.basename(String(plan.source || ""))),
      };
      // A copy in flight, with the numbers the button needs: how much of it is
      // done, and how long the same measurement says it will take.
      status.copy = cacheCopyJob;
      status.note = "Everything stays on the disk the app runs from unless you switch the temporary cache on.";
      return json(res, 200, { ok: true, result: status });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  // POST /api/model-cache/prime — copy a model onto the internal disk
  if (req.url === "/api/model-cache/prime" && req.method === "POST") {
    try {
      const body = await readJsonRequestBody(req);
      const filename = path.basename(String(body.model || ""));
      const scope = String(body.scope || "").toLowerCase();
      // The path is never taken from the request — it is looked up in the model
      // folders, so a request cannot point the copier at a file the user did
      // not offer. `scope` only decides which folder a shared name came from.
      const found = cacheableModelPaths().find(
        (entry) => entry.name === filename && (!scope || entry.kind === scope),
      );
      if (!found) {
        return json(res, 400, { ok: false, error: "That model is not in the text or image model folder." });
      }
      if (!fs.existsSync(found.path)) {
        return json(res, 400, { ok: false, error: "That model file could not be found." });
      }
      if (cacheCopyJob && !cacheCopyJob.done && cacheCopyJob.model === filename) {
        const percent = cacheCopyJob.totalBytes > 0
          ? Math.round((cacheCopyJob.copiedBytes / cacheCopyJob.totalBytes) * 100)
          : 0;
        return json(res, 409, {
          ok: false,
          error: `"${filename}" is already being copied — ${percent}% done. The progress is on the model card.`,
          copy: cacheCopyJob,
        });
      }
      // The copy reads the same volume at the same speed the load just measured,
      // so the load's own estimate is the honest answer for "how long will this
      // take" — and it is already on screen next to the button.
      let sizeBytes = 0;
      try {
        sizeBytes = fs.statSync(found.path).size;
      } catch (_) {}
      const speed = loadOutlook.volumeSpeed(found.path);
      cacheCopyJob = {
        model: filename,
        scope: found.kind,
        startedAt: Date.now(),
        copiedBytes: 0,
        totalBytes: sizeBytes,
        bytesPerSecond: speed ? speed.bytesPerSecond : 0,
        estimatedSeconds: speed && sizeBytes ? Math.round(sizeBytes / speed.bytesPerSecond) : null,
        useInternalDisk: body.useInternalDisk === true,
        done: false,
        error: "",
      };
      const job = cacheCopyJob;
      try {
        const result = await modelCache.primeCache(found.path, {
          useInternalDisk: body.useInternalDisk === true,
          onProgress: (progress) => {
            const copied = Number(progress?.copiedBytes) || 0;
            if (copied > cacheCopyJob.copiedBytes) cacheCopyJob.copiedBytes = copied;
          },
        });
        cacheCopyJob = {
          ...job,
          copiedBytes: job.totalBytes,
          done: true,
          finishedAt: Date.now(),
          cachedPath: result?.path || "",
        };
        return json(res, 200, { ok: true, result, copy: cacheCopyJob });
      } catch (error) {
        cacheCopyJob = {
          ...job,
          done: true,
          finishedAt: Date.now(),
          error: error.message || String(error),
        };
        throw error;
      }
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  // POST /api/model-cache/clear — give the internal disk space back
  if (req.url === "/api/model-cache/clear" && req.method === "POST") {
    try {
      // `body` was used here but never read off the request, so this route
      // threw ReferenceError on every call and answered 500. It has never
      // once cleared a cache.
      const body = await readJsonRequestBody(req);
      const result = await modelCache.clearCache({ useInternalDisk: body.useInternalDisk === true });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  // GET|POST /api/resource-governor — what the governor is doing, and the
  // thresholds it does it with.
  //
  // Until now a model could be released with the reason buried in the terminal
  // log and nothing in the app to explain it or tune it. The Performance panel
  // reads this route; POST keeps only the keys the governor understands, and
  // reports a value that cannot be true instead of saving it.
  if (req.url === "/api/resource-governor" && (req.method === "GET" || req.method === "POST")) {
    try {
      let saved = null;
      if (req.method === "POST") {
        const body = await readJsonRequestBody(req);
        saved = saveGovernorOverrides({ file: RESOURCE_GOVERNOR_STATE_PATH, input: body });
        if (saved.rejected?.length) {
          console.warn(
            `  [governor] ignored ${saved.rejected.map((entry) => `${entry.key}: ${entry.reason}`).join(" · ")}`
          );
        }
        const changed = Object.keys(saved.overrides || {});
        console.log(
          `  [governor] settings ${changed.length ? `updated: ${changed.join(", ")}` : "reset to the machine defaults"}`
        );
      }
      const result = describeGovernorSettings({
        tier: machineTier(),
        overrides: readGovernorOverrides(RESOURCE_GOVERNOR_STATE_PATH),
        status: resourceGovernorStatus,
        file: path.relative(ROOT, RESOURCE_GOVERNOR_STATE_PATH) || RESOURCE_GOVERNOR_STATE_PATH,
      });
      return json(res, 200, { ok: true, result, rejected: saved?.rejected || [] });
    } catch (error) {
      return json(res, error.statusCode || 500, { ok: false, error: error.message || String(error) });
    }
  }

  // GET /api/background-model — which model answers background chores, and why
  // that one. The answer is the smallest downloaded model under the cap, so a
  // product-name translation never needs the chat model to be loaded.
  if (req.url === "/api/background-model" && req.method === "GET") {
    try {
      const status = makeSocialAgencyLlmClient().status();
      // "No small model is downloaded" is only half an answer: the catalog knows
      // which one this machine should get, so the panel can offer it in one click.
      let suggestion = null;
      let suggestionReason = "";
      try {
        const choice = backgroundModelSuggestion.chooseSuggestion({
          catalog: readTextModelCatalog(),
          installed: getLlmModels().map((model) => model.filename),
          maxSizeGb: status.maxSizeGb,
          totalRamGb: os.totalmem() / 1024 ** 3,
        });
        suggestion = choice.suggestion;
        suggestionReason = choice.reason;
      } catch (error) {
        suggestionReason = `the model catalog could not be read: ${error?.message || error}`;
      }
      // If the suggested model is already downloading, say how far it is: the
      // click happens here, so its progress belongs here too.
      let download = null;
      try {
        download = backgroundModelSuggestion.describeDownload(readTextModelQueue().items, suggestion);
      } catch {
        download = null;
      }
      return json(res, 200, { ok: true, result: { ...status, suggestion, suggestionReason, download } });
    } catch (error) {
      return json(res, 500, { ok: false, error: error.message || String(error) });
    }
  }

  // GET /api/backend-options
  if (req.url === "/api/backend-options" && req.method === "GET") {
    return json(res, 200, getBackendOptions());
  }

  // GET /api/telemetry
  if (req.url === "/api/telemetry" && req.method === "GET") {
    // This request is the only evidence that somebody is looking at the monitor,
    // so it is what keeps the hardware samplers running — and a client returning
    // after a pause gets the samplers kicked immediately instead of reading the
    // numbers from half an hour ago.
    const wasWatching = telemetryDemand.wanted();
    telemetryDemand.note();
    if (!wasWatching) refreshTelemetryNow();
    return json(res, 200, getTelemetry());
  }

  // GET /api/models — list available model files
  if (req.url === "/api/models" && req.method === "GET") {
    try {
      // One row per *model*, not per file. A Z-Image set is three files on disk and
      // one thing to pick, so the parts are folded into the diffusion model that
      // launches them. The parts still exist — they are just not offered as models.
      const justFiles = fs.readdirSync(MODELS).filter(isModelFile);
      const setParts = new Set(justFiles.filter((filename) => isModelPart(filename)));
      // A part that is itself the diffusion model of a set is kept: it is the row.
      for (const filename of justFiles) {
        const set = resolveModelSet(filename);
        if (set) setParts.delete(filename);
      }
      let files = justFiles
        .filter((filename) => !setParts.has(filename))
        .map((filename) => {
        const info = getModelInfo(filename);
        if (String(filename).toLowerCase().endsWith(".gguf")) {
          info.integrity = checkModelIntegrity(path.join(MODELS, filename));
        }
        // Say what else the row needs, so a half-downloaded set is visible in the
        // list rather than only at the moment of clicking Load.
        const set = resolveModelSet(filename);
        // `set &&` is load-bearing: resolveModelSet returns null for every ordinary
        // checkpoint, and reading .complete off null threw — which the catch below
        // turned into an empty list rather than an error.
        // Attached even when the set is incomplete: "needs 2 more files" is useful
        // *before* clicking Load, and that is the state a half-finished download
        // leaves behind.
        if (set) {
          info.modelSet = {
            architecture: set.architecture,
            vae: set.vae,
            textEncoder: set.textEncoder,
            complete: set.complete,
            missing: set.missing,
            // The row's size is the whole set: 3.9 GB plus a 2.5 GB encoder and a
            // VAE is what has to fit in memory, and the memory checks agree.
            totalBytes: set.totalBytes,
          };
          // The row itself carries the set's size, because that is the number the
          // user is deciding on and the number the memory check will use. A row
          // reading "3.9 GB" for a 6.9 GB load understates it by a third. An
          // incomplete set keeps its own size, since the rest is not on disk yet.
          if (set.complete) {
            info.sizeBytes = set.totalBytes;
            info.size = formatBytes(set.totalBytes);
            info.setFileCount = 1 + [set.vae, set.textEncoder].filter(Boolean).length;
          }
        }
        return info;
      });
      if (downloadState.active && downloadState.filename) {
        files = files.filter(model => model.filename !== downloadState.filename);
      }
      return json(res, 200, { models: files });
    } catch (_) { return json(res, 200, { models: [] }); }
  }

  if (req.url === "/api/openvino-models" && req.method === "GET") {
    const npuInfo = getOpenVinoNpuInfo();
    return json(res, 200, {
      supported: npuInfo.supported,
      reason: npuInfo.reason || "",
      npu: npuInfo.npu || null,
      python: npuInfo.python || "",
      models: npuInfo.supported ? getOpenVinoModelInfo() : [],
    });
  }

  // POST /api/restart-backend — restart with new settings
  if (req.url === "/api/restart-backend" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    console.log("  [api] Restart backend request:", body);
    const newSettings = {};
    if (body.model) {
      // The OpenVINO branch is handed the absolute path this server itself
      // published, and the other branch a filename under the models folder.
      // Either way the answer has to stay inside the folder it came from.
      const modelRoot =
        body.backend_type === "openvino-npu" ? OPENVINO_MODELS : MODELS;
      const containedModel = resolveInsideRoot(modelRoot, body.model);

      if (containedModel === null) {
        return json(res, 400, {
          ok: false,
          error: "Model paths must stay inside the models folder.",
        });
      }

      newSettings.model = containedModel;
    }
    if (body.steps)    newSettings.steps    = parseInt(body.steps);
    if (body.cfgScale) newSettings.cfgScale = parseFloat(body.cfgScale);
    if (body.sampler)  newSettings.sampler  = body.sampler;
    if (body.threads)  newSettings.threads  = parseInt(body.threads);
    if (body.width)    newSettings.width    = parseInt(body.width);
    if (body.height)   newSettings.height   = parseInt(body.height);
    if (typeof body.use_gpu === "boolean") newSettings.useGpu = body.use_gpu;
    if (body.backend_type) {
      newSettings.backendType = String(body.backend_type);
      newSettings.useGpu = body.backend_type !== "cpu";
    }
    if (typeof body.vae_tiling === "boolean") newSettings.vaeTiling = body.vae_tiling;
    if (typeof body.vae_on_cpu === "boolean") newSettings.vaeOnCpu = body.vae_on_cpu;
    if (typeof body.flash_attn === "boolean") newSettings.flashAttn = body.flash_attn;
    try {
      const targetModel = newSettings.model || currentSettings.model || getDefaultModel();
      assertNoOtherActiveRuntime("image", targetModel);
      const requestedSettings = { ...currentSettings, ...newSettings, model: targetModel };
      const imageBackendReady = (backendReady && backendProc) || (openvinoReady && openvinoProc);
      if (imageBackendReady && backendSettingsMatch(currentSettings, requestedSettings)) {
        return json(res, 200, { ok: true, message: "Backend already running with requested settings.", settings: currentSettings, port: PORT_BACKEND });
      }
      if (backendReady && backendProc && appleNpuRuntimeMatches(currentSettings, requestedSettings)) {
        currentSettings = requestedSettings;
        return json(res, 200, { ok: true, message: "Apple NPU backend already running; updated generation defaults.", settings: currentSettings, port: PORT_BACKEND });
      }
      await killBackend();
      await new Promise(r => setTimeout(r, 500));
      if (newSettings.backendType === "openvino-npu") {
        startBackend(newSettings).catch((err) => {
          backendError = err.message || String(err);
          backendLoadState = {
            ...backendLoadState,
            active: false,
            phase: "OpenVINO NPU model load failed",
          };
          console.error("  [openvino-npu] Startup failed:", backendError);
        });
        return json(res, 200, { ok: true, message: "OpenVINO NPU backend starting...", settings: currentSettings, port: PORT_BACKEND });
      }
      if (newSettings.backendType === "apple-npu") {
        const backendPort = await findAvailableBackendPort();
        PORT_BACKEND = backendPort;
        newSettings.backendPort = backendPort;
        currentSettings = { ...currentSettings, ...newSettings };
        backendLoadState = {
          active: true,
          phase: "Starting Apple NPU backend...",
          progress: 1,
          current: 0,
          total: 0,
          speed: "",
          model: path.basename(newSettings.model || targetModel),
          backendMode: "Apple NPU",
          backendBinary: path.basename(getCoreMLPythonPath()),
          device: "",
        };
        startBackend(newSettings).catch((err) => {
          backendError = err.message || String(err);
          backendLoadState = {
            ...backendLoadState,
            active: false,
            phase: "Apple NPU model load failed",
          };
          console.error("  [coreml-npu] Startup failed:", backendError);
        });
        return json(res, 200, { ok: true, message: "Apple NPU backend starting...", settings: { ...currentSettings, ...newSettings }, port: backendPort });
      }
      await startBackend(newSettings);
      return json(res, 200, { ok: true, message: "Backend restarting...", settings: currentSettings, port: PORT_BACKEND });
    } catch (err) {
      backendError = err.message || String(err);
      return json(res, jsonErrorStatus(err), { ok: false, error: backendError, code: err.code || "", activeRuntime: err.activeRuntime || null, port: PORT_BACKEND });
    }
  }

  // POST /api/stop-backend
  if (req.url === "/api/stop-backend" && req.method === "POST") {
    await killBackend();
    await killOpenVinoWorker();
    return json(res, 200, { ok: true });
  }

  // POST /api/download-backend
  if (req.url === "/api/download-backend" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    if (downloadState.active) return json(res, 409, { ok: false, error: "Another download is already active." });
    try {
      const backendId = String(body.backend_id || body.backendId || body.id || "");
      startImageBackendDownload(backendId);
      return json(res, 200, { ok: true, message: "Backend download started", backendId });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message || String(err) });
    }
  }

  // POST /api/download-model
  if (req.url === "/api/download-model" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const { url } = body;
    if (!url) return json(res, 400, { error: "URL is required" });
    try {
      const job = startModelDownload(url);
      return json(res, 200, { ok: true, message: "Download started", filename: job.filename, downloadId: job.id });
    } catch (err) {
      return json(res, 409, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.url === "/api/llm/download-model" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const url = String(body.url || "");
    if (!url) return json(res, 400, { ok: false, error: "URL is required" });
    try {
      const directUrl = url.includes("huggingface.co") ? url.replace("/blob/", "/resolve/") : url;
      const overrideFilename = body.filename ? path.basename(String(body.filename)) : null;
      const filename = overrideFilename || path.basename(new URL(directUrl).pathname);
      if (!filename.toLowerCase().endsWith(".gguf")) {
        return json(res, 400, { ok: false, error: "Text model URL must point to a .gguf file." });
      }
      const projector = body.projectorUrl && body.projectorFilename
        ? { url: String(body.projectorUrl), filename: path.basename(String(body.projectorFilename)) }
        : await resolveHuggingFaceProjector(directUrl, filename);
      const job = startModelDownload(directUrl, filename, LLM_MODELS, "text");
      return json(res, 200, {
        ok: true,
        message: "Text model download started",
        filename,
        downloadId: job.id,
        projectorUrl: projector?.url || "",
        projectorFilename: projector?.filename || "",
      });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message || String(err) });
    }
  }

  if (req.url === "/api/download-openvino-model" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const modelId = String(body.model_id || body.modelId || "");
    if (!modelId) return json(res, 400, { ok: false, error: "model_id is required" });
    try {
      startOpenVinoModelDownload(modelId);
      return json(res, 200, { ok: true, message: "OpenVINO model download started" });
    } catch (err) {
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

  // GET /api/download-progress
  if (req.url === "/api/download-progress" && req.method === "GET") {
    if (!downloadState.active && downloadState.kind === "backend" && downloadState.backendId) {
      const backend = IMAGE_BACKEND_DOWNLOADS[downloadState.backendId];
      const installed = backend &&
        fs.existsSync(path.join(backend.destDir, backend.exeName)) &&
        fs.existsSync(path.join(backend.destDir, backend.requiredDll));
      if (installed && !downloadState.error) {
        cachedBackendOptions = null;
        downloadState = {
          active: false,
          filename: "",
          progress: 0,
          speed: "0 MB/s",
          eta: 0,
          totalBytes: 0,
          downloadedBytes: 0,
          error: null,
        };
      }
    }
    const modelSummary = summarizeModelDownloads();
    // Partial files, reported alongside the jobs. A download killed by a closed
    // window or a sleeping machine leaves "<name>.part" behind, and it is invisible
    // in the model list — so the space is gone, nothing says why, and the next
    // attempt at the same file silently deletes it. Exposing it lets the Library
    // say "a previous attempt left 1.2 GB" instead of looking idle.
    const partials = listPartialDownloads([MODELS, LLM_MODELS, SPEECH_MODELS]);
    if ((modelSummary.downloads || []).length > 0) {
      return json(res, 200, { ...modelSummary, partials });
    }
    return json(res, 200, { ...downloadState, partials });
  }

  // POST /api/cancel-download
  if (req.url === "/api/cancel-download" && req.method === "POST") {
    let body = {};
    try { body = await readJsonBody(req, res, 64 * 1024) || {}; } catch (_) {}
    const cancelled = cancelModelDownload(body.filename || body.id || "");
    return json(res, 200, { ok: true, cancelled });
  }

  // GET /api/generation-progress
  if (req.url === "/api/generation-progress" && req.method === "GET") {
    // Polled once a second while the browser generates straight against the
    // backend, so this is the server's only view of that work: it timestamps the
    // image engine and keeps a make-room release from taking it mid-image.
    noteEngineUsed("image");
    return json(res, 200, {
      ...generationState,
      backendMode: generationState.backendMode || currentSettings.backendMode || "",
      backendDevice: generationState.backendDevice || currentSettings.backendDevice || "",
    });
  }

  if (req.url === "/api/openvino-generate" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    try {
      return json(res, 200, await generateWithOpenVino(body));
    } catch (err) {
      return json(res, err.statusCode || 500, { ok: false, error: err.message || String(err) });
    }
  }

  // GET /api/outputs
  if (req.url === "/api/outputs" && req.method === "GET") {
    return json(res, 200, { outputs: listGeneratedOutputs() });
  }

  // GET /api/output-file?filename=...
  if (req.url.startsWith("/api/output-file") && req.method === "GET") {
    const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const filename = path.basename(parsed.searchParams.get("filename") || "");
    const filePath = path.join(OUTPUTS, filename);
    if (!filename || !fs.existsSync(filePath)) {
      return json(res, 404, { error: "Output file not found" });
    }
    const ext = path.extname(filePath).toLowerCase();
    fs.readFile(filePath, (err, data) => {
      if (err) return json(res, 500, { error: err.message });
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      res.end(data);
    });
    return;
  }

  // GET /api/reference-file?filename=... — the bytes of an uploaded reference
  // image.
  //
  // The Generator stores references on disk and keeps only a name in
  // localStorage: full-resolution photos as base64 overflow the ~5 MB quota,
  // and the write failed silently, losing the whole panel on the next reload.
  //
  // `/api/output-file` cannot serve these files — it takes path.basename() of
  // the query, so anything inside the `references/` subfolder never survives —
  // hence a route of its own. Uploads are content-addressed
  // (`ref-<sha256>.<ext>`), so a given name is always the same bytes and the
  // response can be cached indefinitely.
  if (req.url.startsWith("/api/reference-file") && req.method === "GET") {
    const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const requested = String(parsed.searchParams.get("filename") || "");
    const filename = path.basename(requested);
    const filePath = path.join(REFERENCE_OUTPUTS, filename);
    if (!filename || !pathInside(filePath, REFERENCE_OUTPUTS) || !fs.existsSync(filePath)) {
      return json(res, 404, { ok: false, error: "Reference file not found" });
    }
    const ext = path.extname(filePath).toLowerCase();
    fs.readFile(filePath, (err, data) => {
      if (err) return json(res, 500, { ok: false, error: err.message });
      res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Cache-Control": "public, max-age=31536000, immutable",
      });
      res.end(data);
    });
    return;
  }

  if (req.url.startsWith("/sa-products/") && req.method === "GET") {
    const rel = decodeURIComponent(req.url.replace(/^\/sa-products\//, "").split("?")[0] || "");
    const filePath = path.join(SA_PRODUCTS_DIR, rel);
    if (!rel || !pathInside(filePath, SA_PRODUCTS_DIR) || !fs.existsSync(filePath)) {
      return json(res, 404, { ok: false, error: "Product image not found" });
    }
    const ext = path.extname(filePath).toLowerCase();
    fs.readFile(filePath, (err, data) => {
      if (err) return json(res, 500, { ok: false, error: err.message });
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Access-Control-Allow-Origin": "*" });
      res.end(data);
    });
    return;
  }

  if (req.url.startsWith("/tts-outputs/") && req.method === "GET") {
    const filename = path.basename(decodeURIComponent(req.url.replace(/^\/tts-outputs\//, "").split("?")[0] || ""));
    const filePath = path.join(TTS_OUTPUTS, filename);
    if (!filename || !pathInside(filePath, TTS_OUTPUTS) || !fs.existsSync(filePath)) {
      return json(res, 404, { ok: false, error: "TTS output not found" });
    }
    const ext = path.extname(filePath).toLowerCase();
    fs.readFile(filePath, (err, data) => {
      if (err) return json(res, 500, { ok: false, error: err.message });
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      res.end(data);
    });
    return;
  }

  // POST /api/save-output
  if (req.url === "/api/save-output" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return;
      const saved = saveGeneratedOutput(body.image, body.metadata || {});
      return json(res, 200, { ok: true, output: { ...saved, url: `/api/output-file?filename=${encodeURIComponent(saved.image)}` } });
    } catch (err) {
      console.error("  [api] Failed to save output:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

  // POST /api/delete-outputs
  if (req.url === "/api/delete-outputs" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, res);
      if (!body) return;
      const deleted = deleteGeneratedOutputs(body.outputs || []);
      return json(res, 200, { ok: true, deleted });
    } catch (err) {
      console.error("  [api] Failed to delete outputs:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

  // POST /api/import-model?filename=...
  if (req.url.startsWith("/api/import-model") && req.method === "POST") {
    try {
      const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const result = await streamModelUpload(req, parsed.searchParams.get("filename"));
      return json(res, 200, { ok: true, message: `Imported ${result.filename}`, model: result, filename: result.filename });
    } catch (err) {
      console.error("  [api] Failed to import model:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

  if (req.url.startsWith("/api/llm/import-model") && req.method === "POST") {
    try {
      const parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const result = await streamModelUpload(req, parsed.searchParams.get("filename"), LLM_MODELS, "text");
      return json(res, 200, { ok: true, message: `Imported ${result.filename}`, model: result });
    } catch (err) {
      console.error("  [api] Failed to import text model:", err);
      return json(res, err.statusCode || 500, { ok: false, error: err.message });
    }
  }

  if (req.url === "/api/llm/delete-model" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const filename = path.basename(String(body.filename || ""));
    const modelPath = path.join(LLM_MODELS, filename);
    if (!filename || !pathInside(modelPath, LLM_MODELS)) {
      return json(res, 400, { ok: false, error: "Invalid filename" });
    }
    if (llmSettings.model === filename && llmProc) await killLlm();
    try {
      fs.unlinkSync(modelPath);
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, err.statusCode || (err.code === "ENOENT" ? 404 : 500), {
        ok: false,
        error: err.code === "ENOENT" ? "Text model not found" : err.message,
      });
    }
  }

  // POST /api/delete-model
  if (req.url === "/api/delete-model" && req.method === "POST") {
    const body = await readJsonBody(req, res);
    if (!body) return;
    const { filename } = body;
    if (!filename) return json(res, 400, { error: "Filename is required" });
    
    const openvinoModel = findOpenVinoModel(filename);
    const safeFilename = path.basename(filename);
    const modelPath = path.join(MODELS, safeFilename);
    
    try {
      if (openvinoModel?.installed && openvinoModel.path && pathInside(openvinoModel.path, OPENVINO_MODELS)) {
        fs.rmSync(openvinoModel.path, { recursive: true, force: true });
        cachedBackendOptions = null;
        console.log(`  [api] Deleted OpenVINO model: ${openvinoModel.id}`);
        return json(res, 200, { ok: true, message: `Deleted ${openvinoModel.name}` });
      } else if (fs.existsSync(modelPath)) {
        fs.unlinkSync(modelPath);
        console.log(`  [api] Deleted model file: ${safeFilename}`);
        return json(res, 200, { ok: true, message: `Deleted ${safeFilename}` });
      } else {
        return json(res, 404, { error: "Model file not found" });
      }
    } catch (err) {
      console.error(`  [api] Failed to delete model ${safeFilename}:`, err);
      return json(res, err.statusCode || 500, { error: err.message });
    }
  }

  // LUKE_AI_WORKFLOW_BUILDER_V1 — /api/ai-workflow/* (workflows CRUD + run history)
  if (req.url.startsWith("/api/ai-workflow")) {
    const handled = await getAiWorkflowRuntime().handleApiRequest(req, res, { readJsonRequestBody, json });
    if (handled !== false) return;
  }

  if (req.url.startsWith("/api/social-agency")) {
    // All v2.2 agency routes + the legacy v1 endpoints live in social-agency-runtime.cjs
    // Wire I2V jobs here (request scope): prepareImageToVideoJobExecution is declared
    // inside this request handler, so module-scope code cannot see it.
    getSocialAgencyRuntime().setImageToVideoJobs({
      createJob: (payload) => getImageToVideoJobManager().createJob({ payload }),
      prepare: (payload, jobId) => prepareImageToVideoJobExecution(payload, jobId),
      start: (jobId, prepared) => getImageToVideoProcessRunner().startPreparedJob(jobId, {
        args: prepared.workerArgs,
        output: { videoUrl: prepared.outputRelative, output: prepared.outputRelative, modelId: prepared.modelId },
      }),
      getJob: (jobId) => getImageToVideoJobManager().getJob(jobId),
      failJob: (jobId, error) => getImageToVideoJobManager().failJob(jobId, error),
      cancelJob: (jobId) => getImageToVideoJobManager().cancelJob(jobId),
    });
    const handled = await getSocialAgencyRuntime().handleApiRequest(req, res, { readJsonRequestBody, json });
    if (handled !== false) return;
  }

  if (req.url.startsWith("/api/")) {
    return json(res, 404, { ok: false, error: "Unknown API endpoint" });
  }

/**
 * Resolve a path a caller asked for and refuse to leave the folder it belongs
 * in. Returns null when it escapes.
 *
 * path.join happily walks ".." out of the root, and the request body is not a
 * place to trust a path from: POST /api/restart-backend took body.model straight
 * into the image backend's model argument, so a body naming ../../../../etc/...
 * put an arbitrary file on a subprocess command line. Nothing else in this file
 * contained a request-derived path either.
 */
function resolveInsideRoot(rootDir, requested) {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(path.join(root, String(requested == null ? "" : requested)));

  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    return null;
  }

  return resolved;
}

function cacheControlForStaticFile(requestUrl) {
  const pathname = String(requestUrl || "/").split("?")[0].split("#")[0];
  // index.html changes with every build (it points at the new hashes), so it
  // must always be revalidated. Fingerprinted bundles never change their
  // content, so they can be cached forever.
  if (pathname === "/" || pathname === "/index.html") {
    return "no-cache, must-revalidate";
  }
  if (pathname.startsWith("/assets/")) {
    return "public, max-age=31536000, immutable";
  }
  return "no-cache";
}

  // ── Static frontend files ─────────────────────────────────────────────────
  //
  // req.url is the raw request target, and path.resolve walks ".." straight out
  // of DIST. Without a containment check this served anything on the machine:
  // GET /../../../../../etc/passwd answered 200 with the password file, and a
  // canary written outside the build came back verbatim. Both measured against a
  // running server, not reasoned about. Anything resolving outside the built
  // frontend now gets the same answer as an unknown route inside the app.
  const requestedPath = String(req.url || "/").split("?")[0].split("#")[0];
  const distRoot = path.resolve(DIST);
  let filePath = path.resolve(
    distRoot,
    requestedPath.startsWith("/") ? `.${requestedPath}` : `./${requestedPath}`
  );

  // A missing hashed bundle used to fall through to index.html while keeping
  // the .js/.css MIME type. The browser then tried to parse HTML as JavaScript,
  // the whole SPA failed to boot, and Settings looked broken in a dozen
  // unrelated ways (no borders, no separators, half the page missing). Assets
  // must 404 loudly; only extensionless SPA routes get the index.html shell.
  const isStaticAsset = requestedPath.startsWith("/assets/")
    || /\.(js|mjs|cjs|css|map|json|webmanifest|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|pfb|bcmap|wasm|mp3|mp4)$/i.test(requestedPath);
  const missingAsset = () => {
    res.writeHead(404, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end("Frontend asset missing: the built bundle is incomplete or the browser cached an old index.html. Restart LUKE (./mac.sh / ./linux.sh) to rebuild, then hard-refresh.");
  };

  if (filePath !== distRoot && !filePath.startsWith(`${distRoot}${path.sep}`)) {
    if (isStaticAsset) return missingAsset();
    filePath = path.join(distRoot, "index.html");
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    if (isStaticAsset) return missingAsset();
    filePath = path.join(distRoot, "index.html");
  }

  const ext  = path.extname(filePath).toLowerCase();
  const mime = MIME[ext] || "application/octet-stream";

  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end("Not found"); return; }
    res.writeHead(200, {
      "Content-Type": mime,
      // Vite fingerprints every bundle (TextChat-BTsA6k4P.js). Without these
      // headers the browser keeps the old bundle after an update and the user
      // sees a UI that no longer exists in the code.
      "Cache-Control": cacheControlForStaticFile(req.url || "/"),
    });
    res.end(data);
  });
};

/**
 * One bad request must not take the application down.
 *
 * The handler above is a single async function nine thousand lines long. Node
 * ends the process on an unhandled rejection, so a throw anywhere in it that no
 * route caught — POST /api/assets with a body it did not recognise did exactly
 * this — killed LUKE AI STUDIO outright, for every conversation, over one
 * malformed request. Nothing in this file had an uncaughtException or
 * unhandledRejection handler either.
 *
 * So the rejection is caught here. If nothing has been written yet the caller
 * gets a 500 saying so; if a stream is already open the headers are committed
 * and all that is left is to end it. Either way the process stays up.
 */
const server = http.createServer((req, res) => {
  Promise.resolve()
    .then(() => handleRequest(req, res))
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);

      console.error(`  [http] Unhandled error on ${req.method} ${req.url}: ${message}`);
      if (error instanceof Error && error.stack) console.error(error.stack);

      if (res.writableEnded || res.headersSent) {
        try {
          res.end();
        } catch {}
        return;
      }

      try {
        json(res, error?.statusCode || 500, { ok: false, error: message });
      } catch {
        try {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: message }));
        } catch {}
      }
    });
});

server.timeout = 0; // Disable socket timeout for large model uploads/downloads

// LUKE_AI_I2V_STARTUP_MAINTENANCE_RUN_V1
runImageToVideoStartupMaintenance();

// Social Agency automation core: 60s scheduler tick, Asia/Bangkok
if (process.env.LUKE_SOCIAL_AGENCY_SCHEDULER === "off") {
  console.log("  [social-agency] Scheduler autostart disabled via LUKE_SOCIAL_AGENCY_SCHEDULER=off");
} else {
  getSocialAgencyRuntime().startScheduler();
}

server.listen(PORT_FRONTEND, "0.0.0.0", () => {
  console.log("");
  console.log("  ============================================================");
  console.log("   LUKE AI STUDIO      |  Running");
  console.log("   Server Build: " + SERVER_BUILD);
  console.log("   Frontend : http://localhost:" + PORT_FRONTEND);
  console.log("   Image API: http://127.0.0.1:" + PORT_BACKEND);
  console.log("   Text API : starts on http://127.0.0.1:" + PREFERRED_LLM_PORT);
  console.log("   Speech   : managed locally, API on frontend port");
  console.log("   TTS      : Kokoro ONNX managed locally, API on frontend port");
  console.log("  ============================================================");
  console.log("");

  // Do not auto-start backend; wait for selection from the Web UI
  console.log("  [backend] Ready. Waiting for model load request from the webapp...");
});

/**
 * The code this process exits with when it wants the launcher to start it again.
 *
 * 75 is EX_TEMPFAIL: "temporary failure, the operation may succeed if retried".
 * The launcher owns the process tree — it started llama-server's parent and it
 * kills everything on Ctrl+C — so the restart has to be *its* decision. A
 * backend that spawned its own replacement would outlive that trap and become
 * exactly the orphan /api/llm/processes was written to find.
 */
const RESTART_EXIT_CODE = 75;
let restartPending = false;

// Graceful shutdown
function stopSocialAgencyScheduler() {
  try {
    if (socialAgencyRuntime) socialAgencyRuntime.stopScheduler();
  } catch {}
}
/**
 * Stop everything this process owns, then exit.
 *
 * One list, because there are now two ways to leave: a signal, and a restart
 * asked for over HTTP. A restart that skipped this would leave llama-server
 * holding port 10086 and the arena pool holding VRAM — an orphan, which is what
 * /api/llm/processes exists to make visible in the first place.
 */
let shutdownStarted = false;
async function shutdownAll(code = 0) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  stopSocialAgencyScheduler();
  await killBackend();
  await killOpenVinoWorker();
  await killLlm();
  await stopSpeech();
  await stopTts();
  await unloadArenaPool();
  await shutdownRuntimeSupervisor();
  process.exit(code);
}
process.on("SIGINT", () => shutdownAll(0));
process.on("SIGTERM", () => shutdownAll(0));


// LUKE_AI_RUNTIME_SUPERVISOR_SHUTDOWN_V3
let runtimeSupervisorShutdownStarted =
  false;

async function shutdownRuntimeSupervisor() {
  if (runtimeSupervisorShutdownStarted) {
    return;
  }

  runtimeSupervisorShutdownStarted =
    true;

  try {
    await textRuntimeSupervisor.shutdown();
  } catch (error) {
    console.error(
      "[runtime-supervisor] shutdown failed:",
      error instanceof Error
        ? error.message
        : String(error)
    );
  }
}

process.once(
  "SIGINT",
  async () => {
    await shutdownRuntimeSupervisor();
    process.exit(0);
  }
);

process.once(
  "SIGTERM",
  async () => {
    await shutdownRuntimeSupervisor();
    process.exit(0);
  }
);
