import React, { memo, useMemo, useState, useRef, useCallback, useEffect } from "react";
import { Sparkles, Download, Copy, RefreshCw, Check, Trash2, ImagePlus, ChevronRight } from "lucide-react";
import ReferenceManager from "./ReferenceManager";
import {
  REFERENCE_STORAGE_KEY,
  blobToDataUrl,
  describeDroppedSources,
  referenceFileUrl,
  referenceHasSource,
  referencesNeedingHydration,
  toPersistedReferences,
} from "../lib/reference-storage.mjs";
import QualityPanel from "./QualityPanel";
import { 
  generateImage, 
  planImageSteps,
  // The window the request clamps the denoise to. The strength slider below
  // drives the same setting the Reference Manager's Denoise Guidance does, so
  // it takes its ends from here rather than writing the window a second time.
  DENOISE_GUIDANCE_MIN,
  DENOISE_GUIDANCE_MAX,
  DEFAULT_IMG2IMG_DENOISE,
  resolveImagePlan,
  applyQualityPreset,
  startServer, 
  stopServer, 
  waitForServerReady, 
  getBackendStatus, 
  getGenerationProgress, 
  saveGeneratedOutput, 
  deleteGeneratedOutputs,
  getLlmStatus,
  listLlmModels,
  startLlm,
  chatWithLlm,
  containsThai,
  cleanEnhancedPrompt
} from "../services/api";
import { THAI_IMAGE_PROMPT_SYSTEM, ENGLISH_IMAGE_PROMPT_SYSTEM, fitToPromptBudget } from "../services/imagePromptTemplates";
import "./Generator.css";

const GalleryItem = memo(({ img, idx, isSelected, onClick }) => {
  const handleClick = (e) => {
    onClick(idx, e);
  };
  return (
    <div
      className={`gallery-item ${isSelected ? "selected" : ""}`}
      onClick={handleClick}
      title={`Prompt: ${img.prompt}\nSeed: ${img.seed}${img.duration_sec ? `\nTime: ${img.duration_sec.toFixed(1)}s` : ""}`}
    >
      <img src={img.url} className="gallery-thumb" alt="Thumbnail" loading="lazy" decoding="async" />
      {isSelected && (
        <div className="gallery-select-badge">
          <Check size={14} />
        </div>
      )}
    </div>
  );
});

/**
 * What to tell the user to try, given what actually failed.
 *
 * The panel used to print one hint for every error: "try lowering the
 * resolution". That is reasonable for an out-of-memory failure and actively
 * misleading for an HTTP 405, which means the request reached something that
 * does not accept that method on that path — no resolution will fix it.
 *
 * Returns null when there is nothing honest to suggest.
 */
export function generationHint(message) {
  const text = String(message || "");
  const status = text.match(/HTTP (\d{3})/);
  const code = status ? Number(status[1]) : null;

  if (code === 405 || code === 501) {
    return (
      <>
        This is not a size problem. <strong>{code}</strong> means the request reached a server, but not
        one that serves image endpoints — the image backend is not running on the port the app is
        using. Open Model Manager and start the image backend, then generate again.
      </>
    );
  }
  if (code === 502 || code === 503 || code === 504) {
    return (
      <>
        The image backend is not answering. Start it from <strong>Model Manager</strong>, or check the
        terminal for a backend error, then generate again.
      </>
    );
  }
  if (code === 404) {
    return (
      <>
        The server has no image endpoint at that address. Restart the backend from{" "}
        <strong>Model Manager</strong> so the app reloads it at the right port.
      </>
    );
  }
  if (/out of memory|OOM|allocation|CUDA error|failed to allocate/i.test(text)) {
    return (
      <>
        The backend ran out of memory. Try a smaller size in <strong>Image Constraints</strong> (e.g.
        512x512), a lighter model, or close other applications.
      </>
    );
  }
  if (/invalid|unsupported|not supported|must be/i.test(text)) {
    return (
      <>
        The backend rejected one of the settings. Check <strong>Image Constraints</strong> and the
        quality panel, and try a preset the loaded model supports.
      </>
    );
  }
  return null;
}

function Generator({
  prompt,
  setPrompt,
  negativePrompt,
  setNegativePrompt,
  constraints,
  setConstraints,
  activeModel,
  generatedImages,
  setGeneratedImages,
  isGenerating,
  setIsGenerating,
  generationProgress,
  setGenerationProgress,
  setActiveTab,
  showAlert = async ({ message }) => window.alert(message),
  showConfirm = async ({ message }) => window.confirm(message),
  specs,
  textSettings,
}) {
  const [outputImage, setOutputImage] = useState(null);
  const [outputSeed, setOutputSeed] = useState(null);
  const [genDuration, setGenDuration] = useState(null);
  const [copySuccess, setCopySuccess] = useState(false);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [estimatedLeftTime, setEstimatedLeftTime] = useState(0);
  const [currentStep, setCurrentStep] = useState(0);
  // The backend samples floor(steps x denoise) of what it is sent, so an img2img
  // run is given more steps than the user asked for (see planImageSteps). This is
  // the total the run is really working through — the progress endpoint reports it.
  const [activeTotalSteps, setActiveTotalSteps] = useState(0);
  const [generationStepPlan, setGenerationStepPlan] = useState(null);
  const [generationSpeed, setGenerationSpeed] = useState("");
  const [isCpuFallback, setIsCpuFallback] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [isRestartingBackend, setIsRestartingBackend] = useState(false);
  const [restartLoadProgress, setRestartLoadProgress] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [isDecoding, setIsDecoding] = useState(false);
  const [selectedGalleryIndexes, setSelectedGalleryIndexes] = useState([]);
  const [baseImage, setBaseImage] = useState(null);
  const [referenceImages, setReferenceImages] = useState(() => {
    try {
      // LUKE_AI_REFERENCE_PERSISTENCE_SCHEMA_V1
      const parsed =
        JSON.parse(
          localStorage.getItem(
            "image-generator-references"
          ) || "[]"
        );

      return Array.isArray(
        parsed
      )
        ? parsed.map(
            (item) => ({
              ...item,

              referenceType:
                String(
                  item.referenceType ||
                  item.type ||
                  item?.metadata
                    ?.referenceType ||
                  "generic"
                )
                  .trim()
                  .toLowerCase(),

              weight:
                Math.max(
                  0.2,
                  Math.min(
                    1,
                    Number(
                      item.weight ??
                      item?.metadata
                        ?.referenceWeight ??
                      0.85
                    )
                  )
                ),

              referenceLock:
                item.referenceLock !==
                undefined
                  ? Boolean(
                      item.referenceLock
                    )
                  : item?.metadata
                      ?.referenceLock !==
                    undefined
                    ? Boolean(
                        item.metadata
                          .referenceLock
                      )
                    : true,

              metadata: {
                ...(
                  item.metadata ||
                  {}
                ),

                referenceType:
                  String(
                    item.referenceType ||
                    item.type ||
                    item?.metadata
                      ?.referenceType ||
                    "generic"
                  )
                    .trim()
                    .toLowerCase(),

                referenceWeight:
                  Math.max(
                    0.2,
                    Math.min(
                      1,
                      Number(
                        item.weight ??
                        item?.metadata
                          ?.referenceWeight ??
                        0.85
                      )
                    )
                  ),

                referenceLock:
                  item.referenceLock !==
                  undefined
                    ? Boolean(
                        item.referenceLock
                      )
                    : item?.metadata
                        ?.referenceLock !==
                      undefined
                      ? Boolean(
                          item.metadata
                            .referenceLock
                        )
                      : true,
              },
            })
          )
        : [];
    } catch (_) {
      return [];
    }
  });
  const [referenceSettings, setReferenceSettings] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("image-generator-reference-settings") || "{}");
    } catch (_) {
      return {};
    }
  });
  const normalizedReferenceSettings = {
    mode: "Appearance Lock",
    strength: 1.35,
    similarityBoost: 1,
    lockIdentity: true,
    combineAll: true,
    faceLock: true,
    hairLock: true,
    clothingLock: true,
    bodyLock: true,
    denoiseGuidance: DEFAULT_IMG2IMG_DENOISE,
    preset: "",
    ...referenceSettings,
  };

  // What the request will carry, which is what the slider has to show. The
  // request reads the denoise off the reference settings, not off the image
  // constraints — the slider used to write the constraints, so it was visible
  // exactly when it could do nothing, and the number on screen was not the
  // number the backend received.
  const transformationStrength = (() => {
    const raw = Number(normalizedReferenceSettings.denoiseGuidance);
    if (!Number.isFinite(raw)) return DEFAULT_IMG2IMG_DENOISE;
    return Math.min(DENOISE_GUIDANCE_MAX, Math.max(DENOISE_GUIDANCE_MIN, raw));
  })();

  const [isEnhancing, setIsEnhancing] = useState(false);
  const [autoTranslateThai, setAutoTranslateThai] = useState(() => {
    try { return localStorage.getItem("luke.autoTranslateThai") !== "off"; } catch { return true; }
  });
  const [translatedFromThai, setTranslatedFromThai] = useState(null);
  const [thaiNotice, setThaiNotice] = useState("");
  const timerRef = useRef(null);
  const abortControllerRef = useRef(null);
  const hasRealGenerationStepRef = useRef(false);

  // A reference with a disk copy is remembered by URL, not by bytes. Writing the
  // base64 sources here is what used to overflow the ~5 MB quota and lose the
  // whole panel on the next reload, so the write now goes through
  // `toPersistedReferences`, which keeps only what localStorage can hold and
  // reports what it had to leave out.
  const [referenceDroppedNote, setReferenceDroppedNote] = useState("");

  useEffect(() => {
    const { items, droppedSourceNames } = toPersistedReferences(referenceImages);
    try {
      localStorage.setItem(REFERENCE_STORAGE_KEY, JSON.stringify(items));
      setReferenceDroppedNote(describeDroppedSources(droppedSourceNames));
    } catch (err) {
      // Even the reduced list can exceed the quota: other keys share the origin.
      // Say so rather than logging a warning nobody sees.
      console.warn("Could not persist reference images", err);
      setReferenceDroppedNote(
        "The reference list is too large to remember between reloads — remove some references, or upload them again after restarting."
      );
    }
  }, [referenceImages]);

  // References restored from localStorage carry a URL, not bytes. Fetch those
  // back once per mount so the panel can preview them and the request has
  // something to send — and mark the ones that no longer exist on disk, instead
  // of leaving a tile that looks usable and produces nothing.
  const referenceHydrationRef = useRef(new Set());
  useEffect(() => {
    const pending = referencesNeedingHydration(referenceImages, {
      attempted: [...referenceHydrationRef.current],
    });
    if (pending.length === 0) return;
    let cancelled = false;

    (async () => {
      for (const item of pending) {
        referenceHydrationRef.current.add(item.id);
        const url = item.url || referenceFileUrl(item.existingPath);
        try {
          const response = await fetch(url);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const dataUrl = await blobToDataUrl(await response.blob());
          if (cancelled) return;
          setReferenceImages((prev) =>
            prev.map((entry) => (entry.id === item.id ? { ...entry, src: dataUrl, sourceMissing: false } : entry))
          );
        } catch (err) {
          if (cancelled) return;
          console.warn("[references] Could not restore a reference image", item.id, err?.message || err);
          setReferenceImages((prev) =>
            prev.map((entry) => (entry.id === item.id ? { ...entry, sourceMissing: true } : entry))
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // Runs on the reference list, but each id is attempted once (the ref above),
    // so a failed fetch does not retry on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referenceImages]);

  useEffect(() => {
    try {
      localStorage.setItem("image-generator-reference-settings", JSON.stringify(normalizedReferenceSettings));
    } catch (err) {
      console.warn("Could not persist reference settings", err);
    }
  }, [normalizedReferenceSettings]);

  const enabledReferences = referenceImages.filter((item) => item.enabled);
  // A reference whose bytes never came back (the file is gone from disk, or the
  // upload failed) is not usable. Counting it as active used to send
  // `src: undefined` and generate as if the user had attached nothing, while the
  // panel still showed the tile. Keep the two lists apart so the difference can
  // be said out loud.
  const activeReferences = enabledReferences.filter(referenceHasSource);
  const missingReferences = enabledReferences.filter((item) => !referenceHasSource(item));

  // The numbers this prompt will really be generated with.
  //
  // One plan, computed from the same shared module the server publishes
  // recommendations from, used by the quality panel (to show them) and by
  // api.js's generateImage (to send them). A value on screen that the request
  // does not carry is how the workspace lost its settings to a backend endpoint
  // that ignored them; this is the structural fix for that class of bug.
  const imagePlan = useMemo(
    () => resolveImagePlan(
      // The prompt travels with the plan so the panel can report its length
      // against the model's attention window without a second calculation.
      { ...constraints, negativePromptDefault: "", prompt },
      activeModel
    ),
    [constraints, activeModel, prompt]
  );

  const handleApplyPreset = useCallback((preset) => {
    setConstraints((prev) => applyQualityPreset(prev, preset, activeModel, specs?.tier));
  }, [setConstraints, activeModel, specs]);

  const referencePayload = activeReferences.map((item) => ({
    id: item.id,
    name: item.name,
    role: "Appearance",
    weight: item.weight,
    startAt: 0,
    endAt: 100,
    influence: item.influence,
    pinned: item.pinned,
    notes: item.notes,
    preserveFace: item.preserveFace !== false,
    preserveHair: item.preserveHair !== false,
    preserveClothing: item.preserveClothing !== false,
    preserveBody: item.preserveBody !== false,
    src: item.src,
  }));

  const handleUseReferenceAsBase = useCallback((src) => {
    setBaseImage(src);
  }, []);

  const getBestReferenceSource = useCallback(() => {
    const rolePriority = { Appearance: 10, Source: 9, Character: 8, Face: 8, Product: 4, Pose: 3, Composition: 2, Style: 1 };
    const candidates = activeReferences
      .filter((item) => item.src && item.enabled !== false)
      .slice()
      .sort((a, b) => {
        const pa = rolePriority[a.role] || 0;
        const pb = rolePriority[b.role] || 0;
        return pb - pa || Number(b.pinned === true) - Number(a.pinned === true) || Number(b.weight || 0) - Number(a.weight || 0);
      });
    return candidates[0]?.src || null;
  }, [activeReferences]);

  const buildReferenceStatusText = useCallback(() => {
    // A reference that is switched on but has no bytes is worth naming here: the
    // count on the Generate button would otherwise say "0 references" beside a
    // panel showing tiles, and the user has no way to tell why.
    const missing = missingReferences.length > 0
      ? ` • ${missingReferences.length} reference${missingReferences.length === 1 ? "" : "s"} missing its image — upload again`
      : "";
    if (activeReferences.length === 0) {
      return missing ? `No active reference images${missing}` : "No active reference images";
    }
    const roles = activeReferences.reduce((acc, item) => {
      acc[item.role] = (acc[item.role] || 0) + 1;
      return acc;
    }, {});
    return `${activeReferences.length} appearance reference${activeReferences.length === 1 ? "" : "s"} active • Face / hair / clothing lock enabled${missing}`;
  }, [activeReferences, missingReferences]);

  // Core prompt enhance/translate routine shared by the manual Enhance button
  // and auto-translate on Generate. Returns the enhanced English prompt, or
  // null when the user cancels the text-model load. Throws on hard failures.
  const runPromptEnhance = async (sourceText) => {
    const status = await getLlmStatus();
    let targetModel = status.settings?.model;

    if (!status.ready) {
      const models = await listLlmModels();
      if (models.length === 0) {
        throw new Error("You haven't downloaded any text models yet. Please go to the 'Model Manager' or 'Text Chat' tab to download a GGUF model first.");
      }

      const savedLlm = localStorage.getItem("selectedLlmModel") || models[0]?.filename;
      targetModel = models.some(m => m.filename === savedLlm) ? savedLlm : models[0]?.filename;

      const confirm = await showConfirm({
        title: "Load Text Model?",
        message: `Enhancing your prompt requires loading the local text model "${targetModel}". This will temporarily unload the image model from memory. Do you want to proceed?`,
        confirmLabel: "Load & Enhance",
        cancelLabel: "Cancel"
      });

      if (!confirm) {
        return null;
      }

      const cores = textSettings?.threads || specs?.cpu_cores_physical || 4;
      const context = textSettings?.contextSize || 2048;
      await startLlm(targetModel, {
        threads: cores,
        contextSize: context,
        gpuLayers: -1,
        preferredBackend: textSettings?.preferredBackend
      });
    }

    const isThai = containsThai(sourceText);
    const messages = [
      { role: "system", content: isThai ? THAI_IMAGE_PROMPT_SYSTEM : ENGLISH_IMAGE_PROMPT_SYSTEM },
      { role: "user", content: isThai ? `Translate and expand this image prompt into English: "${sourceText}"` : `Please expand this prompt: "${sourceText}"` }
    ];

    const temp = textSettings?.temperature || 0.7;
    const response = await chatWithLlm(messages, {
      // 55 words is roughly 75 tokens; 128 leaves room to finish a sentence
      // without the model truncating mid-clause, which used to happen at 160
      // only after it had already padded the prompt with filler.
      temperature: temp,
      maxTokens: 128,
    });
    // The templates ask for 55 words; the local text model does not always
    // comply. Handing the image model a 90-word rewrite would make the picture
    // worse while looking helpful, so the result is trimmed to one CLIP chunk
    // on a clause boundary before it replaces the user's prompt.
    return fitToPromptBudget(cleanEnhancedPrompt(response.content));
  };

  const handleEnhancePrompt = async () => {
    if (!prompt.trim() || isEnhancing || isGenerating) return;
    setIsEnhancing(true);
    try {
      const enhanced = await runPromptEnhance(prompt);
      if (enhanced) {
        setTranslatedFromThai(containsThai(prompt) ? prompt : null);
        setPrompt(enhanced);
        setThaiNotice("");
      }
    } catch (err) {
      showAlert({
        title: "Prompt Enhancement Failed",
        message: err.message || String(err),
        danger: true
      });
    } finally {
      setIsEnhancing(false);
    }
  };
  React.useEffect(() => {
    if (constraints.backendType === "apple-npu" || constraints.backendType === "openvino-npu") {
      setBaseImage(null);
    }
  }, [constraints.backendType]);

  const handleBaseImageSelect = (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setErrorMsg("Please choose an image file (PNG, JPG, or WEBP).");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setBaseImage(reader.result);
    reader.onerror = () => setErrorMsg("Could not read the selected image file.");
    reader.readAsDataURL(file);
  };

  const handleClearBaseImage = () => setBaseImage(null);

  // Trigger main image generation process
  const handleGenerate = async () => {
    if (!prompt.trim()) return;

    let effectivePrompt = prompt;
    let thaiOriginal = null;
    setThaiNotice("");
    if (autoTranslateThai && containsThai(prompt)) {
      setIsEnhancing(true);
      try {
        const translated = await runPromptEnhance(prompt);
        if (translated) {
          effectivePrompt = translated;
          thaiOriginal = prompt;
          setPrompt(translated);
          setTranslatedFromThai(prompt);
        } else {
          setThaiNotice("Thai prompt kept as-is (translation skipped). Results may not follow the prompt well.");
        }
      } catch (err) {
        setThaiNotice("Translation failed (" + (err.message || err) + "); generating with the original Thai prompt.");
      } finally {
        setIsEnhancing(false);
      }
    }

    setErrorMsg(null);
    setIsRestartingBackend(true);
    setRestartLoadProgress(null);

    let needsRestart = false;
    try {
      const status = await getBackendStatus();
      if (status && status.settings) {
        // Settings survive a stop — the server keeps them so a restart can reuse
        // them — so matching settings alone do not mean the engine is there.
        // Ask whether it is actually running: this is what brings back a model
        // the server released to free memory, and one that crashed.
        if (!status.running && !status.ready && !status.loading?.active) {
          needsRestart = true;
        }
        const settings = status.settings;
        const currentModelName = settings.model ? settings.model.split(/[\\/]/).pop() : null;
        const targetModelName = activeModel ? activeModel.split(/[\\/]/).pop() : null;
        const requestedBackend = constraints.backendType || (constraints.useGpu === false ? "cpu" : "auto");
        const currentBackend = settings.backendType || (settings.useGpu === false ? "cpu" : "auto");
        const shouldCompareModel = requestedBackend !== "openvino-npu";
        const isCoreMLBackend = requestedBackend === "apple-npu";

        // Only process-level differences reload the model. steps / cfgScale /
        // sampler / width / height are per-request (they ride in the
        // /sdapi/v1 body), so comparing them here meant every quality-preset or
        // shape change triggered a full checkpoint reload — minutes of waiting
        // to change a number the request already carries. The server's own
        // BACKEND_RESTART_SETTING_KEYS holds the same, shorter list.
        if ((shouldCompareModel && currentModelName !== targetModelName) ||
            (!isCoreMLBackend && parseInt(settings.threads) !== parseInt(constraints.threads)) ||
            Boolean(settings.useGpu) !== (constraints.useGpu !== false) ||
            currentBackend !== requestedBackend) {
          needsRestart = true;
        }
      } else {
        needsRestart = true;
      }
    } catch (e) {
      needsRestart = true;
    }

    if (needsRestart) {
      try {
        console.log("Settings out of sync, restarting backend...");
        await startServer(activeModel, constraints);
                let isReady = false;
        let crashError = null;
        const maxStartupPolls = (constraints.backendType === "openvino-npu" || constraints.backendType === "apple-npu") ? 1200 : 240;
        for (let i = 0; i < maxStartupPolls; i++) {
          const status = await getBackendStatus();
          if (status.loading) {
            setRestartLoadProgress({
              progress: status.loading.progress || 0,
              phase: status.loading.phase || "Loading model...",
              speed: status.loading.speed || "",
              current: status.loading.current || 0,
              total: status.loading.total || 0,
              backendMode: status.loading.backendMode || status.settings?.backendMode || "",
              device: status.loading.device || status.settings?.backendDevice || "",
            });
          }
          if (status.ready) {
            isReady = true;
            break;
          }
          if (status.error) {
            crashError = status.error;
            break;
          }
          if (!status.running && !status.loading?.active && i > 3) {
            crashError = "The backend process terminated immediately on startup.";
            break;
          }
          await new Promise((r) => setTimeout(r, 500));
        }

        if (!isReady) {
          throw new Error(crashError || "Backend server failed to start after applying configuration changes.");
        }
      } catch (err) {
        console.error("Failed to restart backend:", err);
        setErrorMsg(err.message || "Failed to sync settings with backend.");
        setIsRestartingBackend(false);
        return;
      }
    }
    setIsRestartingBackend(false);
    setRestartLoadProgress(null);

    if (timerRef.current) clearInterval(timerRef.current);
    setIsGenerating(true);
    setGenerationProgress(0);
    setElapsedTime(0);
    setCurrentStep(0);
    setGenerationSpeed("");
    hasRealGenerationStepRef.current = false;
    setIsCpuFallback(false);
    setIsDecoding(false);
    setGenDuration(null);
    setOutputImage(null);

    // Calculate dynamic step estimation times
    // CPU takes ~35s per step at 512px, ~140s at 1024px. GPU is ~0.04x of CPU time.
    const baseGpuStepTime = (constraints.width >= 1024 ? 140 : 35) * 0.04;
    const baseCpuStepTime = (constraints.width >= 1024 ? 140 : 35);
    
    const gpuSelected = (constraints.backendType || (constraints.useGpu === false ? "cpu" : "auto")) !== "cpu";
    let activeStepTime = gpuSelected ? baseGpuStepTime : baseCpuStepTime;
    let cpuFallbackDetected = false;
    let fallbackTime = 0;
    let fallbackProgress = 0;
    let elapsedSeconds = 0;

    // The request may carry more steps than the user asked for (img2img at a low
    // denoise), so the estimate below counts the steps that will really be run.
    const generationSteps = planImageSteps(
      constraints,
      normalizedReferenceSettings,
      Boolean(baseImage || getBestReferenceSource())
    );
    const plannedRunSteps = generationSteps.sent;
    setActiveTotalSteps(plannedRunSteps);
    setGenerationStepPlan(generationSteps);

    setEstimatedLeftTime(Math.round(plannedRunSteps * activeStepTime));

    timerRef.current = setInterval(async () => {
      elapsedSeconds++;
      setElapsedTime(elapsedSeconds);

      try {
        const progress = await getGenerationProgress();
        if (progress && progress.active) {
          const decoding = progress.decoding || false;
          setIsDecoding(decoding);

          const step = decoding ? (progress.steps || plannedRunSteps || 20) : (progress.step || 0);
          const steps = progress.steps || plannedRunSteps || 20;
          setActiveTotalSteps(steps);
          const speed = decoding ? "" : (progress.speed || "");
          const numericSpeed = parseFloat(speed);
          const backendMode = String(progress.backendMode || "").toLowerCase();
          const backendDevice = String(progress.backendDevice || "").toLowerCase();
          const isConfirmedGpuBackend = (
            backendMode.includes("gpu") ||
            backendMode.includes("vulkan") ||
            backendMode.includes("cuda") ||
            backendMode.includes("rocm") ||
            backendMode.includes("metal") ||
            backendDevice.includes("vulkan") ||
            backendDevice.includes("cuda") ||
            backendDevice.includes("rocm")
          );

          if (decoding || progress.steps > 0) {
            hasRealGenerationStepRef.current = true;
            setCurrentStep(step);
          }
          if (!decoding) {
            setGenerationSpeed(speed);
          } else {
            setGenerationSpeed("decoding");
          }

          // Calculate progress percentage
          let progressPercent = 0;
          if (decoding) {
            progressPercent = 99;
          } else if (steps > 0) {
            progressPercent = Math.round((step / steps) * 100);
          }
          progressPercent = Math.min(99, progressPercent);
          if (decoding || progress.steps > 0) {
            setGenerationProgress(progressPercent);
          } else {
            setGenerationProgress((prev) => Math.max(prev, progressPercent));
          }

          // Calculate remaining time
          let remaining = 0;
          if (decoding) {
            remaining = 3;
          } else {
            if (!isNaN(numericSpeed) && numericSpeed > 0) {
              const remainingSteps = Math.max(0, steps - step);
              if (speed.includes("it/s")) {
                remaining = remainingSteps / numericSpeed;
              } else if (speed.includes("s/it")) {
                remaining = remainingSteps * numericSpeed;
              }
            } else {
              const activeStepTime = gpuSelected ? baseGpuStepTime : baseCpuStepTime;
              remaining = Math.max(0, (steps - step) * activeStepTime);
            }
          }

          // Detect CPU fallback / slow generation if GPU was requested but it runs slow
          if (gpuSelected && !cpuFallbackDetected && !isConfirmedGpuBackend) {
            const isSlowItS = speed.includes("it/s") && numericSpeed < 0.2;
            const isSlowSIt = speed.includes("s/it") && numericSpeed > 5.0;
            if (isSlowItS || isSlowSIt) {
              cpuFallbackDetected = true;
              setIsCpuFallback(true);
            }
          }

          setEstimatedLeftTime(Math.round(remaining));
        } else {
          // Creep up slowly while loading the model/preparing
          setGenerationProgress((prev) => Math.min(15, prev + 1));
          setEstimatedLeftTime((prev) => Math.max(1, prev - 1));
        }
      } catch (e) {
        console.warn("Failed to get generation progress, running simulation fallback:", e);

        // Fallback simulation logic
        if (gpuSelected && !cpuFallbackDetected && elapsedSeconds > plannedRunSteps * baseGpuStepTime * 1.3) {
          cpuFallbackDetected = true;
          setIsCpuFallback(true);
          activeStepTime = baseCpuStepTime;
          fallbackTime = elapsedSeconds;
          fallbackProgress = Math.min(95, Math.round((elapsedSeconds / (plannedRunSteps * baseGpuStepTime)) * 100));
        }

        let step = Math.min(plannedRunSteps - 1, Math.floor(elapsedSeconds / activeStepTime));
        let expectedTotal = plannedRunSteps * activeStepTime;
        if (elapsedSeconds >= expectedTotal) {
          const computedStepTime = Math.ceil(elapsedSeconds / Math.max(0.5, step));
          activeStepTime = Math.max(activeStepTime + 15, computedStepTime + 15);
          expectedTotal = plannedRunSteps * activeStepTime;
          step = Math.min(plannedRunSteps - 1, Math.floor(elapsedSeconds / activeStepTime));
        }
        const remaining = Math.max(1, expectedTotal - elapsedSeconds);
        setEstimatedLeftTime(Math.round(remaining));

        let progressPercent = 0;
        if (cpuFallbackDetected) {
          const remainingProgress = 99 - fallbackProgress;
          const remainingTime = expectedTotal - fallbackTime;
          if (remainingTime > 0) {
            const ratio = Math.min(1.0, (elapsedSeconds - fallbackTime) / remainingTime);
            if (ratio < 0.85) {
              progressPercent = Math.round(fallbackProgress + ratio * remainingProgress);
            } else {
              const x = (elapsedSeconds - (fallbackTime + remainingTime * 0.85)) / (activeStepTime * 2);
              const decay = 1 - Math.exp(-x);
              progressPercent = Math.min(99, Math.round(fallbackProgress + 0.85 * remainingProgress + (0.14 * remainingProgress) * decay));
            }
          } else {
            progressPercent = 99;
          }
        } else {
          if (elapsedSeconds < expectedTotal * 0.85) {
            progressPercent = Math.round((elapsedSeconds / expectedTotal) * 100);
          } else {
            const x = (elapsedSeconds - expectedTotal * 0.85) / (activeStepTime * 2);
            const decay = 1 - Math.exp(-x);
            progressPercent = Math.min(99, Math.round(85 + 14 * decay));
          }
        }
        if (!hasRealGenerationStepRef.current) {
          setGenerationProgress((p) => Math.max(p, progressPercent));
        }
      }
    }, 1000);

    try {
      abortControllerRef.current = new AbortController();
      const primaryReferenceSource = baseImage || getBestReferenceSource();
      const result = await generateImage(
        effectivePrompt,
        negativePrompt,
        constraints,
        activeModel,
        primaryReferenceSource,
        (prog) => setGenerationProgress((prev) => Math.max(prev, prog)),
        abortControllerRef.current.signal,
        referencePayload,
        normalizedReferenceSettings
      );

      if (timerRef.current) clearInterval(timerRef.current);
      setGenerationProgress(100);
      setCurrentStep(plannedRunSteps);
      setActiveTotalSteps(plannedRunSteps);
      setEstimatedLeftTime(0);
      setGenerationSpeed("");

      const metadata = {
        prompt: effectivePrompt,
        originalThaiPrompt: thaiOriginal,
        negativePrompt: negativePrompt,
        seed: result.seed,
        // The plan is what the request was built from, so its numbers are the
        // truthful record; `constraints` is only what the controls last showed.
        steps: imagePlan.steps,
        // img2img at a low denoise sends more steps than the user asked for so
        // the backend's trim still leaves `steps` of real sampling (see api.js).
        stepsSent: result.stepsSent ?? plannedRunSteps,
        stepsCapped: result.stepsCapped === true,
        cfgScale: imagePlan.cfgScale,
        // What actually ran, not what the sliders said. With a shape chosen or a
        // hardware clamp in play these differ, and the metadata file is the only
        // record of a run — a wrong size in it makes "reproduce this" a guess.
        width: imagePlan.width,
        height: imagePlan.height,
        aspect: imagePlan.aspect,
        hires: imagePlan.hires?.enabled ? { ...imagePlan.hires } : null,
        family: imagePlan.family,
        preset: imagePlan.preset,
        sampler: imagePlan.sampler,
        scheduler: imagePlan.scheduler,
        clipSkip: imagePlan.clipSkip,
        model: activeModel,
        mode: (baseImage || getBestReferenceSource()) ? "img2img-reference" : "txt2img-reference",
        // What the request carried, not what the slider held: the denoise is
        // clamped before it goes on the wire, and a metadata file that records
        // the unclamped number cannot reproduce the run.
        denoisingStrength: result.denoise ?? null,
        referenceStatus: buildReferenceStatusText(),
        references: referencePayload,
        referenceSettings: normalizedReferenceSettings,
        duration_sec: result.duration_sec,
        timestamp: new Date().toLocaleTimeString(),
      };
      let savedOutput = null;
      let savedUrl = null;
      try {
        savedOutput = await saveGeneratedOutput(result.image, metadata);
        savedUrl = savedOutput.url;
        if (!savedUrl) {
          throw new Error("The local server saved the image but did not return a file URL.");
        }
      } catch (saveErr) {
        console.error("Generated image could not be saved:", saveErr);
        throw new Error(`Image generated but could not be saved to USB: ${saveErr.message || saveErr}`);
      }

      setOutputImage(savedUrl);
      setOutputSeed(result.seed);
      setGenDuration(result.duration_sec);

      const historyItem = {
        ...metadata,
        ...(savedOutput || {}),
        url: savedUrl,
      };

      setGeneratedImages((prev) => [historyItem, ...prev]);
    } catch (e) {
      if (e.name === "AbortError") {
        console.log("Generation request was aborted by the user");
      } else {
        console.error("Generation failed:", e);
        setErrorMsg(e.message || "Generation failed. Please try again.");
      }
      if (timerRef.current) clearInterval(timerRef.current);
    } finally {
      setIsGenerating(false);
      abortControllerRef.current = null;
    }
  };

  // Stop/Cancel Generation Handler
  const handleCancelGeneration = async () => {
    if (await showConfirm({
      title: "Stop Generation?",
      message: "The current image generation will be cancelled and the local model server may restart.",
      confirmLabel: "Stop",
      danger: true,
    })) {
      if (timerRef.current) clearInterval(timerRef.current);
      
      // Set cancelling state first to keep the progress overlay active in cancelling mode
      setIsCancelling(true);
      
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      
      try {
        console.log("Cancelling: Stopping server to kill generation threads...");
        await stopServer();
        setCurrentStep(0);
        setGenerationSpeed("");
        setIsDecoding(false);
        hasRealGenerationStepRef.current = false;

        if (activeModel) {
          console.log("Cancelling: Restarting server for future generations...");
          await startServer(activeModel, constraints);
          const ready = await waitForServerReady();
          if (!ready) {
            console.warn("Server failed to restart properly.");
          }
        }
      } catch (err) {
        console.error("Failed to restart server on cancellation:", err);
      } finally {
        setIsCancelling(false);
        setIsGenerating(false);
        setGenerationProgress(0);
        setEstimatedLeftTime(0);
      }
    }
  };

  // Copy generated image to clipboard
  const handleCopyImage = async () => {
    if (!outputImage) return;
    try {
      if (outputImage.startsWith("data:image")) {
        // base64 conversion for clipboard
        const response = await fetch(outputImage);
        const blob = await response.blob();
        await navigator.clipboard.write([
          new ClipboardItem({ [blob.type]: blob })
        ]);
      } else {
        // Remote Unsplash images fallback (draw on canvas then copy)
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.src = outputImage;
        img.onload = async () => {
          const canvas = document.createElement("canvas");
          canvas.width = img.width;
          canvas.height = img.height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          canvas.toBlob(async (blob) => {
            await navigator.clipboard.write([
              new ClipboardItem({ [blob.type]: blob })
            ]);
          }, "image/png");
        };
      }
      setCopySuccess(true);
      setTimeout(() => setCopySuccess(false), 2000);
    } catch (err) {
      console.error("Failed to copy image:", err);
    }
  };

  // Download generated image
  const handleDownload = () => {
    if (!outputImage) return;
    const link = document.createElement("a");
    link.href = outputImage;
    link.download = `diffusion-${outputSeed || Date.now()}.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const downloadImageUrl = (url, filename = `diffusion-${Date.now()}.png`) => {
    if (!url) return;
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Reuse prompt settings from history
  const loadHistoryItem = useCallback((item) => {
    setPrompt(item.prompt);
    setNegativePrompt(item.negativePrompt);
    setConstraints((prev) => ({
      ...prev,
      steps: item.steps,
      cfgScale: item.cfgScale,
      width: item.width,
      height: item.height,
      sampler: item.sampler,
      seed: item.seed,
    }));
    setOutputImage(item.url);
    setOutputSeed(item.seed);
    setGenDuration(item.duration_sec ?? item.durationSec ?? null);
  }, [setPrompt, setNegativePrompt, setConstraints]);

  const toggleGallerySelection = useCallback((idx, event) => {
    const multi = event.ctrlKey || event.metaKey || event.shiftKey;
    setSelectedGalleryIndexes((prev) => {
      if (!multi) return [idx];
      return prev.includes(idx) ? prev.filter((item) => item !== idx) : [...prev, idx];
    });
    if (generatedImages[idx]) {
      loadHistoryItem(generatedImages[idx]);
    }
  }, [generatedImages, loadHistoryItem]);

  const selectedGalleryItems = selectedGalleryIndexes
    .map((idx) => generatedImages[idx])
    .filter(Boolean);

  const clearGallerySelection = () => {
    setSelectedGalleryIndexes([]);
  };

  const useSelectedGalleryItem = () => {
    if (selectedGalleryItems[0]) {
      loadHistoryItem(selectedGalleryItems[0]);
    }
  };

  const downloadSelectedGalleryItems = () => {
    selectedGalleryItems.forEach((item, index) => {
      const seed = item.seed ?? Date.now();
      downloadImageUrl(item.url, `diffusion-${seed}-${index + 1}.png`);
    });
  };

  const deleteSelectedGalleryItems = async () => {
    if (selectedGalleryItems.length === 0) return;
    const count = selectedGalleryItems.length;
    const confirmed = await showConfirm({
      title: "Delete Selected Outputs?",
      message: `Delete ${count} selected output${count === 1 ? "" : "s"} from USB? This removes the image and metadata files.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) return;

    try {
      await deleteGeneratedOutputs(selectedGalleryItems);
      const selectedSet = new Set(selectedGalleryIndexes);
      setGeneratedImages((prev) => prev.filter((_, idx) => !selectedSet.has(idx)));
      setSelectedGalleryIndexes([]);

      if (selectedGalleryItems.some((item) => item.url === outputImage)) {
        setOutputImage(null);
        setOutputSeed(null);
        setGenDuration(null);
      }
    } catch (err) {
      console.error("Failed to delete selected outputs:", err);
      showAlert({
        title: "Delete Failed",
        message: err.message || String(err),
        danger: true,
      });
    }
  };

  return (
    <div className="workspace-area">
      <div className="workspace-title-section">
        <h2 className="workspace-title">Generator Dashboard</h2>
        <p className="workspace-subtitle">
          Create high-fidelity images completely locally on your external drive.
        </p>
      </div>

      <div className="generator-layout">
        {/* Left Side: Parameters & Input */}
        <div>
          <div className="m3-card">
            <h3 className="m3-card-title">
              <Sparkles size={18} style={{ color: "var(--md-sys-color-primary)" }} />
              Generation Workspace
            </h3>

            <div className="m3-field-group">
              {/* Prompt Textarea */}
              <div className="m3-text-field">
                <label className="m3-text-field-label">Image Prompt</label>
                <textarea
                  className="m3-textarea generator-prompt"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="Describe the image — subject, setting, light, style. e.g. 'a market stall at dawn, steamed noodles, warm rim light, 35mm, shallow depth of field'"
                  disabled={isGenerating}
                />
              </div>
              {containsThai(prompt) && !translatedFromThai && (
                <div style={{ fontSize: "0.8rem", color: "var(--md-sys-color-primary)", marginTop: "6px" }}>
                  {autoTranslateThai
                    ? "ตรวจพบภาษาไทย — จะแปลเป็นอังกฤษอัตโนมัติตอนกด Generate"
                    : "ตรวจพบภาษาไทย — โมเดลรูปภาพอ่านไทยไม่ออก แนะนำให้กด Enhance หรือเปิด auto-translate"}
                </div>
              )}
              {thaiNotice && (
                <div style={{ fontSize: "0.8rem", color: "var(--md-sys-color-error)", marginTop: "6px" }}>{thaiNotice}</div>
              )}
              {translatedFromThai && (
                <div style={{ display: "flex", gap: "8px", alignItems: "center", marginTop: "8px", padding: "8px 12px", background: "var(--md-sys-color-surface-variant)", borderRadius: "8px", fontSize: "0.8rem" }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    Translated from Thai: {translatedFromThai}
                  </span>
                  <button
                    type="button"
                    className="m3-btn m3-btn-outlined"
                    style={{ height: "30px", flexShrink: 0 }}
                    onClick={() => { setPrompt(translatedFromThai); setTranslatedFromThai(null); setThaiNotice(""); }}
                    disabled={isGenerating || isEnhancing}
                  >
                    Revert
                  </button>
                </div>
              )}
              <label style={{ display: "flex", gap: "8px", alignItems: "center", fontSize: "0.85rem", marginTop: "10px", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={autoTranslateThai}
                  onChange={(e) => {
                    const v = e.target.checked;
                    setAutoTranslateThai(v);
                    try { localStorage.setItem("luke.autoTranslateThai", v ? "on" : "off"); } catch {}
                  }}
                />
                Auto-translate Thai prompt to English before Generate
              </label>

              {/* ── The simple face ──────────────────────────────────────
                  Prompt, one quality choice, and the honest numbers. Everything
                  else — base image, references, backends, seed, memory flags —
                  lives in the details section below, which most images never
                  need to open. */}
              <QualityPanel
                plan={imagePlan}
                constraints={constraints}
                setConstraints={setConstraints}
                activeModel={activeModel}
                specs={specs}
                negativePrompt={negativePrompt}
                setNegativePrompt={setNegativePrompt}
                prompt={prompt}
                onPreset={handleApplyPreset}
                disabled={isGenerating || isEnhancing}
                tier={specs?.tier}
              />

              <details className="generator-advanced">
                <summary>
                  <ChevronRight size={14} />
                  <span>References, base image, seed and engine</span>
                </summary>
                <div className="generator-advanced-body">
                  {constraints.backendType !== "apple-npu" && constraints.backendType !== "openvino-npu" && (
                    <div className="m3-text-field">
                      <label className="m3-text-field-label">Base Image (Optional)</label>
                      {baseImage ? (
                        <div style={{ display: "flex", gap: "12px", alignItems: "center", padding: "12px", background: "var(--md-sys-color-surface-variant)", borderRadius: "var(--md-shape-corner-medium)", border: "1px solid var(--md-sys-color-outline-variant)" }}>
                          <img src={baseImage} alt="Base" style={{ width: "64px", height: "64px", objectFit: "cover", borderRadius: "8px", flexShrink: 0 }} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 600, fontSize: "0.85rem" }}>Base image ready</div>
                            <div style={{ fontSize: "0.75rem", color: "var(--md-sys-color-outline)" }}>
                              The AI will redraw this image guided by your prompt.
                            </div>
                          </div>
                          <button type="button" className="m3-btn m3-btn-error" style={{ height: "34px", flexShrink: 0 }} onClick={handleClearBaseImage} disabled={isGenerating}>
                            <Trash2 size={14} />
                            <span>Remove</span>
                          </button>
                        </div>
                      ) : (
                        <label className="import-box" style={{ margin: 0, padding: "16px", cursor: isGenerating ? "not-allowed" : "pointer" }}>
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            style={{ display: "none" }}
                            onChange={handleBaseImageSelect}
                            disabled={isGenerating}
                          />
                          <ImagePlus className="import-icon" />
                          <span style={{ fontWeight: 600 }}>Upload a base image</span>
                          <span style={{ fontSize: "0.75rem", color: "var(--md-sys-color-outline)", textAlign: "center" }}>
                            Optional. Generate a new image based on one of your own.
                          </span>
                        </label>
                      )}

                      {baseImage && (
                        <div style={{ marginTop: "12px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.8rem", marginBottom: "4px" }}>
                            <span>Transformation strength</span>
                            <span>{transformationStrength.toFixed(2)}</span>
                          </div>
                          <input
                            type="range"
                            min={DENOISE_GUIDANCE_MIN}
                            max={DENOISE_GUIDANCE_MAX}
                            step="0.05"
                            value={transformationStrength}
                            onChange={(e) => setReferenceSettings((prev) => ({ ...prev, denoiseGuidance: Number(e.target.value) }))}
                            disabled={isGenerating}
                            style={{ width: "100%" }}
                          />
                          <div style={{ fontSize: "0.72rem", color: "var(--md-sys-color-outline)", marginTop: "2px" }}>
                            Lower = closer to your image; higher = more creative freedom. This is the same setting as Denoise Guidance in the references
                            panel, and it is the one the request reads.
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="reference-generation-note">
                    <strong>Reference guidance active:</strong> {buildReferenceStatusText()}
                    <span> Single Face / Appearance Lock mode is active. Pin the clearest face photo as Primary for closest likeness.</span>
                  </div>

                  <ReferenceManager
                    referenceImages={referenceImages}
                    setReferenceImages={setReferenceImages}
                    referenceSettings={normalizedReferenceSettings}
                    setReferenceSettings={setReferenceSettings}
                    onUseAsBase={handleUseReferenceAsBase}
                    disabled={isGenerating}
                  />

                  {/* Said where the references are, not in a console warning:
                      a source that could not be kept or fetched back means that
                      tile will produce nothing until it is uploaded again. */}
                  {referenceDroppedNote ? (
                    <p className="generator-hint generator-hint-warn" role="status">
                      {referenceDroppedNote}
                    </p>
                  ) : null}

                  {/* Seed + engine. Steps / CFG / sampler now live in the
                      quality panel, which is where they take effect. */}
                  <div className="m3-text-field">
                    <label className="m3-text-field-label">Seed</label>
                    <div style={{ display: "flex", gap: "8px" }}>
                      <input
                        type="number"
                        className="m3-input"
                        value={constraints.seed}
                        onChange={(e) => setConstraints((prev) => ({
                          ...prev,
                          // 0 is a seed; only an empty box means "pick one".
                          seed: e.target.value === "" ? -1 : parseInt(e.target.value, 10),
                        }))}
                        placeholder="-1 for a random seed"
                      />
                      <button
                        className="m3-btn m3-btn-tonal"
                        type="button"
                        onClick={() => setConstraints((prev) => ({ ...prev, seed: -1 }))}
                      >
                        Random
                      </button>
                      {outputSeed != null && (
                        <button
                          className="m3-btn m3-btn-outlined"
                          type="button"
                          onClick={() => setConstraints((prev) => ({ ...prev, seed: outputSeed }))}
                          title="Reproduce the last image bit for bit"
                        >
                          Reuse {outputSeed}
                        </button>
                      )}
                    </div>
                    <span className="quality-field-hint">The same seed, prompt and settings reproduce the same image.</span>
                  </div>
                </div>
              </details>

              {/* Generate Trigger Button */}
              <button
                className="m3-btn m3-btn-filled"
                style={{ height: "48px", marginTop: "8px" }}
                onClick={handleGenerate}
                disabled={isGenerating || isEnhancing || !prompt.trim() || !activeModel}
              >
                <Sparkles size={18} />
                <span>{!activeModel ? "Select Model to Generate" : (baseImage || activeReferences.some((item) => item.role === "Source")) ? "Generate with References" : "Generate Local Image"}</span>
              </button>
            </div>
          </div>
        </div>

        {/* Right Side: Image Output Preview */}
        <div className="m3-card output-panel">
          <div className="output-image-container">
            {isGenerating || isCancelling || isRestartingBackend ? (
              <div className="progress-overlay">
                {isRestartingBackend ? (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "16px", padding: "20px" }}>
                    <div className="progress-spinner"></div>
                    <div className="progress-text" style={{ fontSize: "1.1rem", fontWeight: 700, textAlign: "center" }}>
                      Syncing Settings & Initializing...
                    </div>
                    {restartLoadProgress ? (
                      <div style={{ width: "min(360px, 90%)" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", fontSize: "0.82rem", fontWeight: 700, marginBottom: "6px" }}>
                          <span>
                            {restartLoadProgress.phase}
                            {restartLoadProgress.speed ? ` (${restartLoadProgress.speed})` : ""}
                          </span>
                          <span>
                            {restartLoadProgress.total > 0
                              ? `Loaded ${restartLoadProgress.current} / ${restartLoadProgress.total} tensors`
                              : `${Math.round(restartLoadProgress.progress)}%`}
                          </span>
                        </div>
                        <div className="progress-bar-container" style={{ margin: 0 }}>
                          <div
                            className="progress-bar-fill"
                            style={{ width: `${Math.min(100, Math.max(0, restartLoadProgress.progress))}%`, transition: "width 0.25s ease" }}
                          ></div>
                        </div>
                        {(restartLoadProgress.backendMode || restartLoadProgress.device) && (
                          <div style={{ fontSize: "0.78rem", opacity: 0.8, textAlign: "center", marginTop: "8px" }}>
                            Loading on {restartLoadProgress.backendMode || "backend"}{restartLoadProgress.device ? ` • ${restartLoadProgress.device}` : ""}
                          </div>
                        )}
                      </div>
                    ) : (
                      <p style={{ fontSize: "0.85rem", opacity: 0.8, textAlign: "center", maxWidth: "280px", margin: 0 }}>
                        Adjusting inference settings and restarting the local model server.
                      </p>
                    )}
                  </div>
                ) : isCancelling ? (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "16px", padding: "20px" }}>
                    <div className="progress-spinner"></div>
                    <div className="progress-text" style={{ fontSize: "1.1rem", fontWeight: 700, textAlign: "center" }}>
                      Cancelling Generation...
                    </div>
                    <p style={{ fontSize: "0.85rem", opacity: 0.8, textAlign: "center", maxWidth: "280px", margin: 0 }}>
                      Stopping CPU/GPU execution threads and reloading model weights. Please wait a moment.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="progress-spinner"></div>
                    <div className="progress-text" style={{ fontSize: "1.1rem", fontWeight: 700 }}>
                      {isDecoding ? "Decoding Latents..." : "Generating Locally..."}
                    </div>
                    
                    {isCpuFallback && (
                      <div style={{ fontSize: "0.8rem", color: "var(--md-sys-color-primary)", fontWeight: 600, background: "var(--md-sys-color-primary-container)", padding: "4px 12px", borderRadius: "12px", margin: "4px 0 8px 0", animation: "pulse 2s infinite" }}>
                        ⚠️ CPU Fallback Detected (Running Slower)
                      </div>
                    )}

                    {/* Real-time stats display */}
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", width: "80%", margin: "8px 0 0 0", fontSize: "0.85rem", opacity: 0.9 }}>
                      <div style={{ textAlign: "left" }}>
                        <strong>Step:</strong> {currentStep} / {activeTotalSteps || constraints.steps} ({Math.max(0, (activeTotalSteps || constraints.steps) - currentStep)} left)
                      </div>
                      <div style={{ textAlign: "right" }}>
                        <strong>Elapsed:</strong> {elapsedTime}s{generationSpeed && ` (${generationSpeed === "decoding" ? "decoding" : generationSpeed})`}
                      </div>
                    </div>

                    {/* The backend trims an img2img schedule by denoising_strength,
                        so the request carries more steps than the user asked for.
                        Say so, or the step count above looks wrong. */}
                    {generationStepPlan?.scaled && (
                      <div style={{ fontSize: "0.78rem", opacity: 0.75, margin: "6px 0 0 0", textAlign: "center" }}>
                        img2img: sending {generationStepPlan.sent} steps so denoise {Number(generationStepPlan.strength).toFixed(2)} still leaves {generationStepPlan.effective} real steps
                        {generationStepPlan.capped && " (capped at 150 — this run will finish short of the requested steps)"}
                      </div>
                    )}

                    <div className="progress-bar-container" style={{ margin: "4px 0 10px 0" }}>
                      <div
                        className="progress-bar-fill"
                        style={{ width: `${generationProgress}%`, transition: "width 1s linear" }}
                      ></div>
                    </div>
                    
                    <div style={{ fontSize: "0.85rem", opacity: 0.8, display: "flex", gap: "8px", alignItems: "center" }}>
                      <span>Progress: {generationProgress}%</span>
                      <span>•</span>
                      <span>Est. remaining: {estimatedLeftTime}s</span>
                    </div>

                    <button 
                      className="m3-btn m3-btn-error" 
                      style={{ marginTop: "16px", height: "36px", padding: "0 24px" }}
                      onClick={handleCancelGeneration}
                    >
                      Stop Generating
                    </button>
                  </>
                )}
              </div>
            ) : outputImage ? (
              <img src={outputImage} className="output-image" alt="Generated Output" />
            ) : errorMsg ? (
              <div style={{ textAlign: "center", padding: "24px", color: "var(--md-sys-color-error)", display: "flex", flexDirection: "column", alignItems: "center", gap: "16px" }}>
                <div style={{ background: "rgba(239, 68, 68, 0.1)", padding: "16px", borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center" }}>
                  <svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                  </svg>
                </div>
                <h3 style={{ margin: 0, fontSize: "1.2rem", fontWeight: "bold" }}>Generation Failed</h3>
                <p style={{ margin: 0, fontSize: "0.95rem", opacity: 0.9, maxWidth: "320px", lineHeight: "1.4" }}>
                  {errorMsg}
                </p>
                <div style={{ marginTop: "8px", fontSize: "0.85rem", opacity: 0.8, color: "var(--md-sys-color-on-surface-variant)", maxWidth: "340px", lineHeight: "1.4" }}>
                  {/* One hint for every failure used to say "lower the
                      resolution" even when the server answered 405 Method Not
                      Allowed — advice that cannot help, pointing at a setting
                      that is not the problem. The hint follows the error now. */}
                  {generationHint(errorMsg)}
                </div>
              </div>
            ) : (
              <div style={{ textAlign: "center" }}>
                <Sparkles className="output-placeholder-icon" />
                <p className="output-placeholder-text">
                  Your generated image will appear here.<br />
                  Enter a prompt on the left and click Generate.
                </p>
              </div>
            )}
          </div>

          {outputImage && !isGenerating && (
            <>
              {/* Telemetry info for previous generation */}
              <div style={{ width: "100%", display: "flex", justifyContent: "space-between", marginTop: "12px", fontSize: "0.8rem", color: "var(--md-sys-color-outline)" }}>
                <span>Seed: {outputSeed}</span>
                {genDuration && <span>Inference Time: {genDuration.toFixed(1)}s</span>}
              </div>
              {/* Actions for generated image */}
              <div className="image-actions">
                <button className="m3-btn m3-btn-tonal" onClick={handleCopyImage}>
                  {copySuccess ? <Check size={16} /> : <Copy size={16} />}
                  <span>{copySuccess ? "Copied" : "Copy"}</span>
                </button>
                <button className="m3-btn m3-btn-outlined" onClick={handleDownload}>
                  <Download size={16} />
                  <span>Save to USB</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* History / Gallery Grid */}
      <div className="gallery-section">
        <div className="gallery-header">
          <h3 className="m3-card-title" style={{ marginBottom: 0 }}>Recent Outputs Gallery</h3>
          {selectedGalleryItems.length > 0 && (
            <div className="gallery-selection-actions">
              <span className="gallery-selection-count">{selectedGalleryItems.length} selected</span>
              <button className="m3-btn m3-btn-tonal" onClick={useSelectedGalleryItem}>
                <Check size={14} />
                <span>Use</span>
              </button>
              <button className="m3-btn m3-btn-outlined" onClick={downloadSelectedGalleryItems}>
                <Download size={14} />
                <span>Download</span>
              </button>
              <button className="m3-btn m3-btn-error" onClick={deleteSelectedGalleryItems}>
                <Trash2 size={14} />
                <span>Delete</span>
              </button>
              <button className="m3-btn m3-btn-outlined" onClick={clearGallerySelection}>
                Clear
              </button>
            </div>
          )}
        </div>
        {generatedImages.length === 0 ? (
          <div className="m3-card gallery-empty">
            No images generated in this session yet. Everything will be saved directly on your external drive.
          </div>
        ) : (
          <>
            <div className="gallery-hint">Click to select one image. Ctrl-click or Shift-click to select multiple.</div>
            <div className="gallery-grid">
              {generatedImages.map((img, idx) => (
                <GalleryItem
                  key={img.image || idx}
                  img={img}
                  idx={idx}
                  isSelected={selectedGalleryIndexes.includes(idx)}
                  onClick={toggleGallerySelection}
                />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default memo(Generator);
