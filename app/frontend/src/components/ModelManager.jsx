import { TEXT_MODEL_LIBRARY } from "../lib/text-model-library.mjs";
import { buildLibraryFromFeed } from "../lib/model-library-feed.mjs";
import { describeDownload as describeDownloadJob } from "../lib/download-progress-label.mjs";
import { describeSetDownload, pickSetOwner } from "../lib/download-set-progress.mjs";
import { getSliderStyle } from "../lib/slider-style.mjs";
import { safeExternalUrl } from "../lib/safe-link.mjs";
import React, { memo, useState, useEffect, useCallback } from "react";
import { FolderOpen, DownloadCloud, RefreshCw, Database, Trash2, Square, HardDrive, Library, AlertTriangle, Search, X, Bot, Cpu, ShieldAlert } from "lucide-react";
import { 
  listLocalModels, 
  startServer, 
  stopServer, 
  importModelFile, 
  deleteModel, 
  getCodingModels,
  saveTextProfile,
  activateTextProfile,
  downloadModel, 
  downloadOpenVinoModel, 
  cancelModelDownload, 
  getDownloadProgress, 
  getBackendStatus, 
  pingServer, 
  formatBytes, 
  normalizeModel,
  listLlmModels,
  startLlm,
  stopLlm,
  downloadLlmModel,
  deleteLlmModel,
  importLlmModel,
  getLlmStatus,
  readContextCeiling,
  getLlmLoadOutlook,
  getModelCacheStatus,
  primeModelCache,
  searchHuggingFaceModels,
  getModelLibraryFeed,
  listSpeechModels,
  startSpeech,
  stopSpeech,
  downloadSpeechModel,
  deleteSpeechModel,
  importSpeechModel,
  getSpeechStatus,
  listTtsModels,
  startTts,
  stopTts,
  downloadTtsModel,
  deleteTtsModel,
  importTtsModel,
  getTtsStatus,
  isLocalServerMode,
  getImageToVideoCapabilityStatus,
  installImageToVideoCapability,
  getImageToVideoCompatibility,
  getModelArenaStatus,
  unloadModelArenaModel,
  unloadAllModelArenaModels
} from "../services/api";
import "./ModelManager.css";

// Seconds as "2 min 4 s" — the copy estimate and its countdown are both spoken
// in minutes, because a 7 GB read never is one.
function formatCopyDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0 ? `${minutes} min ${rest} s` : `${rest} s`;
}

/**
 * "Cache it once" — one shared piece of UI, because the offer is identical for a
 * text model (one 7 GB file) and an image model (a folder of tens of thousands
 * of small files, which is the slowest thing an external disk can be asked to
 * read). Progress, the space check and the honest note about competing with the
 * model that is running all live here rather than twice.
 */
function CacheCopyOffer({ estimateSeconds, plan, copy, onCopy }) {
  const percent = copy && copy.totalBytes > 0
    ? Math.min(100, Math.round((copy.copiedBytes / copy.totalBytes) * 100))
    : 0;
  const remaining = copy && copy.bytesPerSecond > 0 && copy.totalBytes > copy.copiedBytes
    ? formatCopyDuration(Math.round((copy.totalBytes - copy.copiedBytes) / copy.bytesPerSecond))
    : "";
  const neededGb = plan ? Math.round((Number(plan.neededBytes) / 1024 ** 3) * 10) / 10 : 0;

  if (copy && !copy.done) {
    return (
      <>
        <div className="model-progress-bar" style={{ flex: "1 1 160px", margin: 0 }}>
          <div className="model-progress-fill" style={{ width: `${Math.max(5, percent)}%`, transition: "width 0.3s ease" }} />
        </div>
        <span style={{ fontSize: "0.78rem", opacity: 0.85 }}>
          Copying to the internal disk — {percent}%{remaining ? `, about ${remaining} left` : ""}
        </span>
      </>
    );
  }
  if (copy?.error) {
    return <span style={{ fontSize: "0.78rem", color: "var(--md-sys-color-error)" }}>{copy.error}</span>;
  }
  if (copy?.done) {
    return (
      <span style={{ fontSize: "0.78rem" }}>
        Copied to the internal disk
        {copy.finishedAt && copy.startedAt ? ` in ${formatCopyDuration(Math.round((copy.finishedAt - copy.startedAt) / 1000))}` : ""}
        {" "}— the next load reads it from there.
      </span>
    );
  }
  if (plan && plan.fits === false) {
    return (
      <span style={{ fontSize: "0.78rem", color: "var(--md-sys-color-error)" }}>
        The internal disk has {plan.freeGb} GB free and this copy needs about {neededGb} GB. Delete a cached model
        there, or free some space, and this button comes back.
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        className="m3-btn m3-btn-filled"
        style={{ height: "32px", padding: "0 14px", fontSize: "0.78rem", display: "inline-flex", alignItems: "center", gap: "6px" }}
        onClick={onCopy}
      >
        <HardDrive size={13} />
        Cache it once
        {estimateSeconds ? ` (about ${formatCopyDuration(estimateSeconds)})` : plan?.sizeGb ? ` (${plan.sizeGb} GB)` : ""}
      </button>
      <span style={{ fontSize: "0.78rem", opacity: 0.8 }}>
        One read now, then every launch loads from the internal disk in seconds. The copy is disposable and the model
        itself stays where it is; the copy slows the current model while it runs.{" "}
        <a href="#performance" style={{ color: "var(--md-sys-color-primary)" }}>
          The same switch is in Settings → Text Generation → Performance
        </a>
        .
      </span>
    </>
  );
}


const TEXT_LIBRARY_SECTIONS = [
  { id: "text", label: "Text AI" },
  // The coding models are a section of their own because they answer a
  // different question than "what text model should I chat with": they have to
  // call tools, at a low temperature, in a window an agent prompt fits in —
  // and only some of them load on any given machine.
  { id: "code", label: "Code AI" },
  { id: "vision", label: "Vision AI" },
  { id: "open", label: "Open Models" },
  { id: "video", label: "Video AI" },
  { id: "cloud", label: "Cloud AI" },
  { id: "installed", label: "Installed" },
];

const FEATURED_OPEN_MODELS = [
  {
    id: "moonshotai/Kimi-K3",
    name: "Kimi K3",
    publisher: "Moonshot AI",
    format: "Open-weight repository",
    approxSize: "Very large; advanced hardware required",
    notes: "Official native multimodal Kimi model. This repository is not a single GGUF file, so LUKE AI opens the official model page instead of pretending it can perform a one-click local install.",
    pageUrl: "https://huggingface.co/moonshotai/Kimi-K3",
    actionType: "open-page",
    tags: ["text", "vision", "open", "multimodal"],
    fitLabel: "Advanced hardware",
    recommendedFit: false,
  },
];

const CLOUD_AI_MODELS = [
  {
    id: "anthropic/claude",
    name: "Claude",
    publisher: "Anthropic",
    format: "Cloud API",
    approxSize: "No local download",
    notes: "Claude is connected through the Anthropic API. Model weights are not distributed as a downloadable local model.",
    pageUrl: "https://docs.anthropic.com/en/docs/about-claude/models/overview",
    actionType: "connect-cloud",
    tags: ["text", "vision", "cloud"],
  },
];

const MODEL_FILTERS = [
  { id: "vision", label: "Vision" },
  { id: "uncensored", label: "Uncensored" },
];

const MODEL_LIBRARY = [
  {
    // The model this app was ranked best-fit for an 18 GB M3 Pro, and the one it
    // could not offer until now: it is a set of three files, not a checkpoint.
    //
    // Sizes and filenames verified against the repositories themselves, not typed
    // from memory — a wrong filename here is a 404 in the middle of a 3.86 GB
    // download. Q4_K is the quant the engine's maintainer calls the balance point;
    // Q2_K visible artefacts appear below Q4_K.
    group: "Z-Image — newest, fastest (downloads 3 files)",
    items: [
      {
        name: "Z-Image Turbo Q4_K",
        filename: "z_image_turbo-Q4_K.gguf",
        format: "GGUF + VAE + encoder",
        // 3.86 GB model + 319.8 MB VAE + 2.5 GB encoder = 6.6 GB, in the same
        // binary units the server prints. It said 6.7 until the three pieces were
        // added up for the progress bar — the prose had been rounding up.
        approxSize: "6.6 GB total",
        // This file alone, for the set's progress bar. `approxSize` is text
        // because it is displayed; a bar cannot total text.
        modelBytes: 3.86 * 1024 ** 3,
        resolution: "1024x1024",
        notes: "6B distilled model, Apache 2.0, 8 steps at CFG 1. Downloads its VAE (335 MB) and Qwen3-4B text encoder (2.5 GB) first, then this file. Requires the multi-file loader.",
        url: "https://huggingface.co/leejet/Z-Image-Turbo-GGUF/resolve/main/z_image_turbo-Q4_K.gguf",
        recommendedTiers: ["Mid", "High"],
        // Downloaded before the model; the set is useless without them.
        requiredFiles: [
          {
            label: "the VAE (ae.safetensors)",
            filename: "ae.safetensors",
            // 319.8 MB. The card's prose says "335 MB" because that is the same
            // bytes counted in MiB — the mismatch that started this. The bar totals
            // these, so they must be real bytes, not the rounded prose.
            expectedBytes: 335_299_812,
            url: "https://huggingface.co/Comfy-Org/Z-Image-Turbo/resolve/main/split_files/vae/ae.safetensors",
          },
          {
            label: "the Qwen3-4B text encoder",
            filename: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
            // "encoder (2.5 GB)" on the card; see the note on the VAE above.
            expectedBytes: 2.47 * 1024 ** 3,
            url: "https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
          },
        ],
      },
      {
        name: "Z-Image Turbo Q3_K (smallest)",
        filename: "z_image_turbo-Q3_K.gguf",
        format: "GGUF + VAE + encoder",
        approxSize: "5.9 GB total", // 3.14 GB model + 319.8 MB VAE + 2.5 GB encoder
        modelBytes: 3.14 * 1024 ** 3,
        resolution: "1024x1024",
        notes: "The same model at 3.14 GB instead of 3.86 GB. The engine's own docs use this quant for a 4 GB card; artefacts start to show below it.",
        url: "https://huggingface.co/leejet/Z-Image-Turbo-GGUF/resolve/main/z_image_turbo-Q3_K.gguf",
        recommendedTiers: ["Mid", "High"],
        requiredFiles: [
          {
            label: "the VAE (ae.safetensors)",
            filename: "ae.safetensors",
            // 319.8 MB. The card's prose says "335 MB" because that is the same
            // bytes counted in MiB — the mismatch that started this. The bar totals
            // these, so they must be real bytes, not the rounded prose.
            expectedBytes: 335_299_812,
            url: "https://huggingface.co/Comfy-Org/Z-Image-Turbo/resolve/main/split_files/vae/ae.safetensors",
          },
          {
            label: "the Qwen3-4B text encoder",
            filename: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
            // "encoder (2.5 GB)" on the card; see the note on the VAE above.
            expectedBytes: 2.47 * 1024 ** 3,
            url: "https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
          },
        ],
      },
    ],
  },
  {
    group: "SDXL - Best Quality",
    items: [
      {
        name: "Juggernaut XL v9 Lightning",
        filename: "Juggernaut_RunDiffusionPhoto2_Lightning_4Steps.safetensors",
        format: "Safetensors",
        approxSize: "6.6 GB",
        resolution: "1024x1024",
        notes: "Photorealistic SDXL model tuned for 4-8 step Lightning generation.",
        url: "https://huggingface.co/RunDiffusion/Juggernaut-XL-Lightning/resolve/main/Juggernaut_RunDiffusionPhoto2_Lightning_4Steps.safetensors",
        recommendedTiers: ["Mid", "High"],
      },
      {
        name: "DreamShaper XL Lightning",
        filename: "DreamShaperXL_Lightning.safetensors",
        format: "Safetensors",
        approxSize: "6.6 GB",
        resolution: "1024x1024",
        notes: "All-around SDXL model for fantasy art, renders, illustration, and stylized images.",
        url: "https://huggingface.co/Lykon/dreamshaper-xl-lightning/resolve/main/DreamShaperXL_Lightning.safetensors",
        recommendedTiers: ["Mid", "High"],
      },
    ],
  },
  {
    group: "SD 1.5 - Ultra Fast / Low Memory",
    items: [
      {
        name: "DreamShaper 8",
        filename: "DreamShaper_8_pruned.safetensors",
        format: "Safetensors",
        approxSize: "2.1 GB",
        resolution: "512x512",
        notes: "General-purpose SD 1.5 model for illustration, anime, and semi-realistic portraits.",
        url: "https://huggingface.co/Lykon/DreamShaper/resolve/main/DreamShaper_8_pruned.safetensors",
        recommendedTiers: ["Low"],
      },
      {
        name: "CyberRealistic V8",
        filename: "CyberRealistic_V8_FP16.safetensors",
        format: "Safetensors",
        approxSize: "2.1 GB",
        resolution: "512x512",
        notes: "High-fidelity realism and photorealism in the SD 1.5 ecosystem.",
        url: "https://huggingface.co/cyberdelia/CyberRealistic/resolve/main/CyberRealistic_V8_FP16.safetensors",
        recommendedTiers: ["Low"],
      },
      {
        name: "ReV Animated v1.2.2",
        filename: "rev-animated-v1-2-2.safetensors",
        format: "Safetensors",
        approxSize: "2.1 GB",
        resolution: "512x512",
        notes: "Semi-realistic, 2.5D, anime, fantasy, and stylized digital art.",
        url: "https://huggingface.co/danbrown/RevAnimated-v1-2-2/resolve/main/rev-animated-v1-2-2.safetensors",
        recommendedTiers: ["Low"],
      },
    ],
  },
];

// The library lives in its own module so the chat can ask what Work needs
// without pulling the whole manager into the first paint.
const OPENVINO_MODEL_LIBRARY = [
  {
    group: "Intel NPU - OpenVINO Test",
    items: [
      {
        id: "lcm-dreamshaper-v7-fp16",
        name: "LCM DreamShaper v7 FP16",
        filename: "lcm-dreamshaper-v7-fp16",
        format: "OpenVINO",
        backendType: "openvino-npu",
        approxSize: "2.0 GB",
        resolution: "512x512",
        notes: "NPU test model for Windows and Linux. Runs the text encoder on CPU, UNet on Intel NPU, and VAE decoder on Intel GPU or CPU fallback.",
        url: "https://huggingface.co/OpenVINO/LCM_Dreamshaper_v7-fp16-ov",
      },
    ],
  },
];

const TTS_MODEL_LIBRARY = [
  {
    group: "Kokoro Text-to-Speech Models",
    items: [
      {
        id: "kokoro-onnx-q8",
        name: "Kokoro 82M ONNX Q8",
        filename: "kokoro-onnx-q8.json",
        format: "Kokoro ONNX",
        approxSize: "Model cache on first use",
        resolution: "24 kHz WAV",
        notes: "Recommended local TTS model. Good quality and faster startup than full precision on most PCs.",
        url: "kokoro://install/kokoro-onnx-q8",
        pageUrl: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX",
        recommendedTiers: ["Low", "Mid", "High"],
      },
      {
        id: "kokoro-onnx-fp32",
        name: "Kokoro 82M ONNX FP32",
        filename: "kokoro-onnx-fp32.json",
        format: "Kokoro ONNX",
        approxSize: "Model cache on first use",
        resolution: "24 kHz WAV",
        notes: "Full precision Kokoro ONNX path for quality testing. Uses more memory and disk cache.",
        url: "kokoro://install/kokoro-onnx-fp32",
        pageUrl: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX",
        recommendedTiers: ["Mid", "High"],
      },
    ],
  },
];

const COREML_MODEL_LIBRARY = [
  {
    group: "Apple Silicon NPU - CoreML Test",
    items: [
      {
        name: "Stable Diffusion v1.5 CoreML (split_einsum, palettized 6-bit)",
        filename: "coreml-stable-diffusion-v1-5-palettized_split_einsum_v2_compiled",
        format: "CoreML",
        approxSize: "2.0 GB",
        resolution: "512x512",
        notes: "Apple Silicon ANE (Neural Engine) optimized 6-bit palettized Stable Diffusion 1.5 model. Unzips automatically on download completion and runs extremely fast on Mac NPUs.",
        url: "https://huggingface.co/apple/coreml-stable-diffusion-v1-5-palettized/resolve/main/coreml-stable-diffusion-v1-5-palettized_split_einsum_v2_compiled.zip",
      },
      {
        name: "CyberRealistic v1.5 CoreML (6-bit palettized)",
        filename: "cyberrealistic-6bit.coreml",
        format: "CoreML",
        approxSize: "815 MB",
        resolution: "512x512",
        notes: "6-bit palettized CoreML version of CyberRealistic. Extremely fast and optimized for Apple Silicon Neural Engine (ANE).",
        url: "https://huggingface.co/orailnooor/cyberrealistic-coreml/resolve/main/cyberrealistic-6bit.coreml.zip",
      },
      {
        name: "CyberRealistic v1.5 CoreML (Standard)",
        filename: "cyberrealistic.coreml",
        format: "CoreML",
        approxSize: "1.8 GB",
        resolution: "512x512",
        notes: "Standard CoreML version of CyberRealistic. Provides high-fidelity realism optimized for Apple Silicon NPUs.",
        url: "https://huggingface.co/orailnooor/cyberrealistic-coreml/resolve/main/cyberrealistic.coreml.zip",
      },
    ],
  },
];

const getHardwareTier = (specs) => {
  if (!specs) return "Low";
  const ram = Number(specs.ram_total_gb) || 0;
  const vram = Number(specs.gpu_vram_gb) || 0;

  if (vram >= 12 || (vram >= 8 && ram >= 32)) {
    return "High";
  } else if (vram >= 6 || ram >= 16) {
    return "Mid";
  } else {
    return "Low";
  }
};

function ModelManager({ 
  activeModel, 
  setActiveModel, 
  serverRunning, 
  setServerRunning, 
  constraints, 
  setConstraints, 
  telemetry, 
  backendOptions, 
  showAlert = async ({ message }) => window.alert(message), 
  showConfirm = async ({ message }) => window.confirm(message), 
  activeTab,
  specs,
  textSettings,
  setTextSettings,
}) {
  const [activeModelType, setActiveModelType] = useState("image"); // "image", "text", "speech", or "tts"
  const [textLibraryMode, setTextLibraryMode] = useState("text");
  // "I rebuilt it and the new tab is still not there" has four causes and they
  // look identical on screen. /api/health can tell which one this is, so the
  // library says it instead of leaving the user to reinstall the app.
  const [buildHealth, setBuildHealth] = useState(null);
  // Code AI: the verified coding-model catalog, ranked for this machine.
  const [codeCatalog, setCodeCatalog] = useState(null);
  const [codeCatalogBusy, setCodeCatalogBusy] = useState(false);
  const [codeCatalogError, setCodeCatalogError] = useState("");
  const [codeWorkBusyId, setCodeWorkBusyId] = useState("");
  const [videoCapability, setVideoCapability] = useState({ state: "checking", installed: false });
  const [videoCompatibility, setVideoCompatibility] = useState({ models: [] });
  const [videoActionBusy, setVideoActionBusy] = useState(false);
  const [localModels, setLocalModels] = useState([]);
  const [isLoadingModels, setIsLoadingModels] = useState(true);
  const [downloadingModelId, setDownloadingModelId] = useState(null);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [downloadSpeed, setDownloadSpeed] = useState("");
  const [downloadJobs, setDownloadJobs] = useState({});
  // Files a killed download left behind. Without this the panel looks idle while
  // gigabytes sit on disk under names the model list does not show.
  const [partialDownloads, setPartialDownloads] = useState([]);
  const downloadPollingRef = React.useRef(null);
  const [loadingModelId, setLoadingModelId] = useState(null);
  const [modelLoadProgress, setModelLoadProgress] = useState(null);
  // A copy onto the internal disk runs for minutes; the card watches it here so
  // the button that starts it can show progress instead of a dead click.
  const [cacheCopy, setCacheCopy] = useState(null);
  const [importProgress, setImportProgress] = useState(null); // null when not importing
  const [importInfo, setImportInfo] = useState({ filename: "", speed: "0.0", eta: 0, status: "" });
  const [downloadUrl, setDownloadUrl] = useState("");
  const [importAbortController, setImportAbortController] = useState(null);
  const [isUnloading, setIsUnloading] = useState(false);
  const [unloadProgress, setUnloadProgress] = useState({ progress: 0, phase: "" });
  const [pendingLoadModel, setPendingLoadModel] = useState(null);
  const [activeRuntimes, setActiveRuntimes] = useState([]);
  const [arenaInstances, setArenaInstances] = useState([]);
  const [memoryBudget, setMemoryBudget] = useState(null);
  const [vramWarning, setVramWarning] = useState(null);
  const [backendInfo, setBackendInfo] = useState({ backendMode: "", backendBinary: "", backendDevice: "", contextCeiling: null });
  const [activeLlmModel, setActiveLlmModel] = useState(null);
  const [llmRunning, setLlmRunning] = useState(false);
  const [activeSpeechModel, setActiveSpeechModel] = useState(null);
  const [speechRunning, setSpeechRunning] = useState(false);
  const [activeTtsModel, setActiveTtsModel] = useState(null);
  const [ttsRunning, setTtsRunning] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [selectedFilters, setSelectedFilters] = useState([]);
  const [huggingFaceModels, setHuggingFaceModels] = useState([]);
  const [isSearchingModels, setIsSearchingModels] = useState(false);
  const [modelSearchError, setModelSearchError] = useState("");
  const [hasHuggingFaceResults, setHasHuggingFaceResults] = useState(false);
  // The live AI Library. Kept apart from the Hugging Face search above, which is a
  // user-driven query; this is the ambient "what exists now" refresh.
  const [libraryFeed, setLibraryFeed] = useState({});
  const [libraryFeedNote, setLibraryFeedNote] = useState("");
  const [modelSearchPage, setModelSearchPage] = useState(1);
  const [hasMoreModels, setHasMoreModels] = useState(false);
  const [isLoadingMoreModels, setIsLoadingMoreModels] = useState(false);
  const searchRequestRef = React.useRef(0);
  const pendingCompanionDownloadRef = React.useRef(null);
  // Files a model cannot run without, downloaded *before* it rather than after.
  //
  // The companion above runs once the model has finished, which is right for a
  // vision projector: the model works without one. A Z-Image set is the opposite —
  // the diffusion model is useless until its VAE and text encoder are on disk, and
  // downloading 3.86 GB first only to be told the set is incomplete is the sort of
  // thing that makes people give up. So these go first, and the model is only
  // started when they are all there.
  const modelDownloadQueueRef = React.useRef([]);


  const refreshVideoCapability = useCallback(async () => {
    try {
      const [status, compatibility] = await Promise.all([
        getImageToVideoCapabilityStatus(),
        getImageToVideoCompatibility(),
      ]);
      setVideoCapability(status || { state: "not-installed", installed: false });
      setVideoCompatibility(compatibility || { models: [] });
    } catch (error) {
      setVideoCapability({ state: "error", installed: false, message: error.message || String(error) });
    }
  }, []);

  useEffect(() => {
    if (activeModelType === "text" && textLibraryMode === "video") {
      refreshVideoCapability();
      const timer = setInterval(refreshVideoCapability, 2500);
      return () => clearInterval(timer);
    }
    return undefined;
  }, [activeModelType, textLibraryMode, refreshVideoCapability]);

  const handleVideoCapabilityAction = async (repair = false) => {
    setVideoActionBusy(true);
    try {
      await installImageToVideoCapability(repair);
      await refreshVideoCapability();
    } catch (error) {
      await showAlert({ title: repair ? "Repair Failed" : "Installation Failed", message: error.message || String(error), danger: true });
    } finally {
      setVideoActionBusy(false);
    }
  };

  // Ask once on open: a stuck .part file from a previous session is exactly the
  // case where nothing else on screen gives a clue.
  useEffect(() => {
    let alive = true;
    getDownloadProgress()
      .then((status) => {
        if (alive && Array.isArray(status?.partials)) setPartialDownloads(status.partials);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const activeDownloadJobs = Object.values(downloadJobs).filter((job) => job?.active);

  const getDownloadJob = useCallback((...ids) => {
    const wanted = ids.filter(Boolean).map(String);
    return Object.values(downloadJobs).find((job) => wanted.includes(String(job.filename)) || wanted.includes(String(job.id)));
  }, [downloadJobs]);

  // The ceiling the request clamps the context size to, published by the
  // server. Both this card and the Model settings slider write the same
  // setting, so both take their top end from here rather than keeping a copy
  // of the default — a copy is how they came to disagree.
  const contextCeiling = readContextCeiling(backendInfo);
  const contextWindow = Math.max(0, Math.min(contextCeiling, Number(textSettings?.contextSize ?? 0)));
  const updateContextWindow = (nextValue) => {
    const value = Math.max(0, Math.min(contextCeiling, Number.parseInt(nextValue, 10) || 0));
    if (typeof setTextSettings === "function") {
      setTextSettings((prev) => ({ ...(prev || {}), contextSize: value }));
    }
  };
  const adjustContextWindow = (delta) => updateContextWindow(contextWindow + delta);

  const cancelLoadRef = React.useRef(false);
  
  const handleCancelLoad = async () => {
    cancelLoadRef.current = true;
    try {
      await stopServer();
    } catch (err) {
      console.warn("Failed to stop server on cancel:", err);
    }
  };

  const normalizedLocalModels = activeModelType === "speech" || activeModelType === "tts"
    ? localModels.filter((model) => model.filename)
    : localModels.map(normalizeModel).filter((model) => model.filename);
  const displayedLocalModels = activeModelType === "speech" || activeModelType === "tts"
    ? normalizedLocalModels.filter((model) => model.installed)
    : normalizedLocalModels.filter((model) => !model.isProjector);
  const allModelNames = activeModelType === "speech" || activeModelType === "tts"
    ? displayedLocalModels.map((model) => model.filename)
    : normalizedLocalModels.map((model) => model.filename);
  const modelNames = displayedLocalModels.map((model) => model.filename);
  // The Code tab reuses the text slot (same llama.cpp, same app/llm-models),
  // so labels that only look at activeModelType would call it "Text" while the
  // Code Models (GGUF) tab is the one selected.
  const isCodeLibrary = activeModelType === "text" && textLibraryMode === "code";
  const localModelTypeLabel = isCodeLibrary
    ? "Code"
    : activeModelType === "image"
      ? "Image"
      : activeModelType === "text"
        ? "Text"
        : activeModelType === "speech"
          ? "Speech"
          : "TTS";
  const isBusy = loadingModelId !== null || isUnloading;
  
  const openvinoSupported = Boolean(backendOptions?.openvinoNpu?.supported);
  const appleNpuSupported = Boolean(
    backendOptions?.options?.some((opt) => opt.id === "apple-npu") ||
    backendOptions?.unavailable?.some((opt) => opt.id === "apple-npu")
  );
  const displayedHuggingFaceModels = huggingFaceModels.filter((model) => (
    selectedFilters.every((filterId) => model.tags?.includes(filterId))
  ));

  const getModelTypeLabel = (type) => {
    if (type === "image") return "Image";
    if (type === "text") return "Text";
    if (type === "speech") return "Speech";
    if (type === "tts") return "TTS";
    return "Model";
  };

  const getRuntimeForType = (type) => {
    if (type === "image" && serverRunning && activeModel) {
      return { type: "image", model: activeModel, label: getModelTypeLabel("image") };
    }
    if (type === "text" && llmRunning && activeLlmModel) {
      return { type: "text", model: activeLlmModel, label: getModelTypeLabel("text") };
    }
    if (type === "speech" && speechRunning && activeSpeechModel) {
      return { type: "speech", model: activeSpeechModel, label: getModelTypeLabel("speech") };
    }
    if (type === "tts" && ttsRunning && activeTtsModel) {
      return { type: "tts", model: activeTtsModel, label: getModelTypeLabel("tts") };
    }
    return null;
  };

  const getActiveHeavyRuntime = () => (
    getRuntimeForType("image") ||
    getRuntimeForType("text")
  );

  /**
   * Concurrency policy: models may stay loaded together.
   * LUKE AI STUDIO used to force an unload before loading another runtime
   * (image ↔ chat). Loading now runs in parallel; the server only logs a memory
   * advisory when several heavy models share the same memory pool, and each
   * loaded model keeps its own Unload button in AI Library.
   */
  const blockLoadIfOtherRuntimeActive = (modelId, targetType) => {
    return false;
  };

  // LUKE_AI_LIBRARY_LOADED_MODELS_V1
  // Every runtime can be resident at the same time, so AI Library shows one
  // overview of everything that is currently loaded in memory.
  const loadedModels = [
    ...(Array.isArray(activeRuntimes) ? activeRuntimes : [])
      .filter((runtime) => runtime && runtime.type !== "arena" && runtime.model)
      .map((runtime) => ({
        type: runtime.type,
        label: runtime.label || "Model",
        model: runtime.model,
        ready: runtime.ready !== false,
      })),
    ...(Array.isArray(arenaInstances) ? arenaInstances : []).map((instance) => ({
      type: "arena",
      label: "Arena",
      model: instance.modelId,
      ready: instance.status === "ready",
    })),
  ];

  const handleUnloadRuntime = async (runtime) => {
    if (!runtime || isUnloading) return;
    if (runtime.type === "arena") {
      setIsUnloading(true);
      try {
        await unloadModelArenaModel(runtime.model);
      } catch (err) {
        showAlert({ title: "Unload Failed", message: err.message || String(err), danger: true });
      } finally {
        setIsUnloading(false);
      }
      return;
    }
    await handleUnloadModel(runtime);
  };

  const handleUnloadAllRuntimes = async () => {
    if (isUnloading || loadedModels.length === 0) return;
    for (const runtime of loadedModels) {
      await handleUnloadRuntime(runtime);
    }
    try {
      await unloadAllModelArenaModels();
    } catch (_) {}
    setActiveRuntimes([]);
    setArenaInstances([]);
  };
  
  let visibleModelLibrary = [];
  if (activeModelType === "image") {
    // Newest first, bundled after: the hand-written entries are what the app is
    // known to run, so they stay reachable, but they are no longer what the tab
    // leads with. The live group only contains checkpoints this app can start.
    visibleModelLibrary = [
      ...(libraryFeed.image || []),
      ...MODEL_LIBRARY,
    ];
    if (openvinoSupported) {
      visibleModelLibrary = [...visibleModelLibrary, ...OPENVINO_MODEL_LIBRARY];
    }
    if (appleNpuSupported) {
      visibleModelLibrary = [...visibleModelLibrary, ...COREML_MODEL_LIBRARY];
    }
  } else if (activeModelType === "text") {
    // Only for "open" library mode: the other modes are deliberately curated
    // (cloud, vision, code, installed) and a live list would undo that.
    if (textLibraryMode === "open" && (libraryFeed.text || []).length > 0) {
      visibleModelLibrary = [...(libraryFeed.text || []), ...visibleModelLibrary];
    }
    if (textLibraryMode === "video") {
      visibleModelLibrary = [];
    } else if (textLibraryMode === "cloud") {
      visibleModelLibrary = [{ group: "Cloud AI", items: CLOUD_AI_MODELS }];
    } else if (textLibraryMode === "open") {
      visibleModelLibrary = [{ group: "Featured Open Models", items: FEATURED_OPEN_MODELS }];
    } else if (textLibraryMode === "vision") {
      const visionItems = (hasHuggingFaceResults ? displayedHuggingFaceModels : TEXT_MODEL_LIBRARY[0].items)
        .filter((model) => model.tags?.includes("vision") || model.projectorUrl || /vision|llava|vl/i.test(`${model.name || ""} ${model.notes || ""}`));
      visibleModelLibrary = [{ group: "Vision AI Models", items: visionItems }];
    } else if (textLibraryMode === "installed") {
      visibleModelLibrary = [];
    } else if (textLibraryMode === "code") {
      // Rendered by its own section below: the catalog is per-machine and comes
      // from the server, not from Hugging Face search.
      visibleModelLibrary = [];
    } else {
      visibleModelLibrary = [{
        group: "Recommended Text Models from Hugging Face",
        items: hasHuggingFaceResults ? displayedHuggingFaceModels : TEXT_MODEL_LIBRARY[0].items,
      }];
    }
  } else if (activeModelType === "speech") {
    const speechItems = normalizedLocalModels.filter((model) => model.url).map((model) => ({
      ...model,
      format: "Whisper.cpp",
      approxSize: model.size,
      notes: model.notes || `${model.language || "Speech"} transcription model. Stored in app/speech-models/.`,
      recommendedTiers: model.recommended ? ["Low", "Mid", "High"] : [],
    }));
    visibleModelLibrary = [
      ...(libraryFeed.speech || []),
      {
        group: "Thai Speech Models / โมเดลถอดเสียงภาษาไทย",
        items: speechItems.filter((model) => model.language === "Thai" || model.languageCode === "th"),
      },
      {
        group: "Whisper Speech Models",
        items: speechItems.filter((model) => model.language !== "Thai" && model.languageCode !== "th"),
      },
    ].filter((group) => group.items.length > 0);
  } else {
    visibleModelLibrary = [...(libraryFeed.tts || []), ...TTS_MODEL_LIBRARY];
  }

  // Refresh the live library for whichever category is on screen.
  //
  // Not on every keystroke: the server caches for six hours, and the point is that
  // the list is never years out of date, not that it is second-fresh. A failure is
  // reported once, quietly, and the bundled list stays — being offline is not an
  // error the user has to fix before generating an image.
  useEffect(() => {
    const category = activeModelType;
    if (!["image", "text", "speech", "tts"].includes(category)) return;
    let cancelled = false;
    (async () => {
      const result = await getModelLibraryFeed(category);
      if (cancelled) return;
      if (!result.ok || result.models.length === 0) {
        setLibraryFeedNote(result.error || "");
        return;
      }
      const groups = buildLibraryFromFeed(result.models, category);
      setLibraryFeed((prev) => ({ ...prev, [category]: groups }));
      setLibraryFeedNote("");
    })();
    return () => {
      cancelled = true;
    };
  }, [activeModelType]);

  useEffect(() => {
    if (activeModelType !== "text") return;
    const requestId = ++searchRequestRef.current;
    const timer = setTimeout(async () => {
      setIsSearchingModels(true);
      setModelSearchError("");
      try {
        const result = await searchHuggingFaceModels(modelSearch, selectedFilters, 1);
        if (requestId !== searchRequestRef.current) return;
        const matchingModels = result.models.filter((model) => (
          selectedFilters.every((filterId) => model.tags?.includes(filterId))
        ));
        setHuggingFaceModels(matchingModels);
        setHasHuggingFaceResults(true);
        setModelSearchPage(1);
        setHasMoreModels(result.hasMore);
      } catch (err) {
        if (requestId !== searchRequestRef.current) return;
        setHuggingFaceModels([]);
        setHasHuggingFaceResults(false);
        setHasMoreModels(false);
        setModelSearchError(err.message || "Could not search Hugging Face.");
      } finally {
        if (requestId === searchRequestRef.current) setIsSearchingModels(false);
      }
    }, modelSearch ? 400 : 0);
    return () => clearTimeout(timer);
  }, [activeModelType, modelSearch, selectedFilters]);

  /**
   * The one card that owns a shared download.
   *
   * Z-Image Q4_K and Q3_K fetch the same VAE and the same text encoder, so a job
   * for `ae.safetensors` matched both cards: clicking Q4 showed "Downloading" on
   * Q3 as well, and both buttons were disabled — the click looked like it had
   * started two models when it started one. Lives below visibleModelLibrary
   * because that is what it reads.
   */
  const downloadOwner = pickSetOwner(
    (Array.isArray(visibleModelLibrary) ? visibleModelLibrary : []).flatMap((section) =>
      (section?.items || [])
        .filter((item) => item?.filename)
        .map((item) => ({ filename: item.filename, requiredFiles: item.requiredFiles || [] }))
    ),
    activeDownloadJobs,
    downloadingModelId
  );

  const toggleModelFilter = (filterId) => {
    setSelectedFilters((current) => (
      current.includes(filterId)
        ? current.filter((id) => id !== filterId)
        : [...current, filterId]
    ));
  };

  const handleLoadMoreModels = async () => {
    if (isLoadingMoreModels || !hasMoreModels) return;
    const nextPage = modelSearchPage + 1;
    setIsLoadingMoreModels(true);
    setModelSearchError("");
    try {
      const [result] = await Promise.all([
        searchHuggingFaceModels(modelSearch, selectedFilters, nextPage),
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]);
      const matchingModels = result.models.filter((model) => (
        selectedFilters.every((filterId) => model.tags?.includes(filterId))
      ));
      setHuggingFaceModels((current) => {
        const known = new Set(current.map((model) => model.id));
        return [...current, ...matchingModels.filter((model) => !known.has(model.id))];
      });
      setModelSearchPage(result.page);
      setHasMoreModels(result.hasMore);
    } catch (err) {
      setModelSearchError(err.message || "Could not load more Hugging Face models.");
    } finally {
      setIsLoadingMoreModels(false);
    }
  };
  
  const getLocalModelInfo = (modelId) => localModels.map(normalizeModel).find((model) => model.filename === modelId);

  const fetchModels = useCallback(async () => {
    setIsLoadingModels(true);
    try {
      if (activeModelType === "image") {
        const list = await listLocalModels();
        setLocalModels(list.map(normalizeModel).filter((model) => model.filename));
      } else if (activeModelType === "text") {
        const list = await listLlmModels();
        setLocalModels(list.map(normalizeModel).filter((model) => model.filename));
      } else if (activeModelType === "speech") {
        const list = await listSpeechModels();
        setLocalModels(list.filter((model) => model.filename));
      } else {
        const list = await listTtsModels();
        setLocalModels(list.filter((model) => model.filename));
      }
    } catch (e) {
      console.error(e);
      setLocalModels([]);
    } finally {
      setIsLoadingModels(false);
    }
  }, [activeModelType]);

  useEffect(() => {
    if (activeTab === "models") {
      fetchModels();
      checkActiveDownload();
    }
  }, [activeTab, fetchModels]);

  useEffect(() => {
    fetchModels();
    checkActiveDownload();
  }, [activeModelType]);

  // Copy the model that just loaded slowly onto the internal disk. The estimate
  // beside the button is the same measurement the load printed, because the copy
  // reads the same volume at the same speed.
  const copyModelToInternalDisk = async (modelId, scope = "text") => {
    if (!modelId) return;
    setCacheCopy({ model: modelId, copiedBytes: 0, totalBytes: 0, done: false, error: "" });
    try {
      const answer = await primeModelCache(modelId, { scope, useInternalDisk: true });
      setCacheCopy(answer?.copy || answer?.result || { model: modelId, done: true, error: "" });
    } catch (error) {
      setCacheCopy((prev) => ({ ...(prev || {}), model: modelId, done: true, error: error.message || String(error) }));
    }
  };

  // Whether caching is worth offering at all, and whether it would even fit —
  // a copy that runs out of room fails four minutes in, so the card asks first.
  const canOfferCache = Boolean(
    !backendInfo.llmLastLoad?.cached && backendInfo.llmLoadOutlook?.level === "warn" && activeLlmModel
  );
  const [cachePlanForActive, setCachePlanForActive] = useState(null);
  useEffect(() => {
    if (!canOfferCache || !activeLlmModel) {
      setCachePlanForActive(null);
      return undefined;
    }
    let active = true;
    (async () => {
      const status = await getModelCacheStatus(true);
      const plans = Array.isArray(status?.result?.plans) ? status.result.plans : [];
      const match = plans.find((entry) => String(entry?.source || "").split("/").pop() === activeLlmModel) || null;
      if (active) setCachePlanForActive(match);
    })();
    return () => {
      active = false;
    };
  }, [canOfferCache, activeLlmModel]);

  // Image models are folders; the slowest thing an external disk can be asked to
  // read, and until now the only way to cache one was the Settings card buried
  // inside the Text Generation section.
  const [imageCachePlan, setImageCachePlan] = useState(null);
  useEffect(() => {
    if (activeModelType !== "image" || !activeModel) {
      setImageCachePlan(null);
      return undefined;
    }
    let active = true;
    (async () => {
      const status = await getModelCacheStatus(true);
      const plans = Array.isArray(status?.result?.plans) ? status.result.plans : [];
      const match = plans.find(
        (entry) => entry?.kind === "image" && String(entry?.source || "").split("/").pop() === activeModel,
      ) || null;
      if (active) setImageCachePlan(match);
    })();
    return () => {
      active = false;
    };
  }, [activeModelType, activeModel]);
  const canOfferImageCache = Boolean(imageCachePlan && imageCachePlan.external !== false && !imageCachePlan.cached);

  const cacheCopyRunning = Boolean(cacheCopy && !cacheCopy.done);
  useEffect(() => {
    if (!cacheCopyRunning) return undefined;
    let active = true;
    const tick = async () => {
      const status = await getModelCacheStatus(true);
      const job = status?.result?.copy || status?.copy || null;
      if (active && job) setCacheCopy(job);
    };
    const timer = window.setInterval(tick, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [cacheCopyRunning]);

  useEffect(() => {
    let cancelled = false;
    const updateBackendInfo = async () => {
      try {
        const [sdStatus, llmStatus, speechStatus, ttsStatus] = await Promise.all([
          getBackendStatus(),
          getLlmStatus(),
          getSpeechStatus(),
          getTtsStatus()
        ]);
        if (cancelled) return;
        
        setActiveRuntimes(Array.isArray(sdStatus.activeRuntimes) ? sdStatus.activeRuntimes : []);
        setMemoryBudget(sdStatus.memoryBudget && typeof sdStatus.memoryBudget === "object" ? sdStatus.memoryBudget : null);
        try {
          const arenaStatus = await getModelArenaStatus();
          if (!cancelled) setArenaInstances(Array.isArray(arenaStatus.instances) ? arenaStatus.instances : []);
        } catch (_) {}

        setBackendInfo({
          backendMode: sdStatus.settings?.backendMode || sdStatus.loading?.backendMode || "",
          backendBinary: sdStatus.settings?.backendBinary || sdStatus.loading?.backendBinary || "",
          backendDevice: sdStatus.settings?.backendDevice || sdStatus.loading?.device || "",
          llmBackendMode: llmStatus.settings?.backendMode || llmStatus.settings?.backendBinary || "",
          // The window the context size is clamped to, so this card caps at the
          // same number the Model settings slider does. Both write the same
          // setting; a copy of the default here would cap below it.
          contextCeiling: llmStatus.contextCeiling ?? null,
          // What the last text model load cost, and what the next one is expected
          // to cost. Both numbers come from the backend, which measured the disk.
          llmLastLoad: llmStatus.lastLoad || null,
          llmLoadOutlook: llmStatus.loadOutlook || null,
          speechBackendMode: speechStatus.settings?.backendMode || speechStatus.backendMode || "",
          ttsBackendMode: ttsStatus.settings?.backendMode || ttsStatus.backendMode || "",
        });
        
        if (llmStatus.ready) {
          setActiveLlmModel(llmStatus.settings?.model || null);
          setLlmRunning(true);
        } else {
          setActiveLlmModel(null);
          setLlmRunning(false);
        }
        if (speechStatus.ready) {
          setActiveSpeechModel(speechStatus.settings?.model || null);
          setSpeechRunning(true);
        } else {
          setActiveSpeechModel(null);
          setSpeechRunning(false);
        }
        if (ttsStatus.ready) {
          setActiveTtsModel(ttsStatus.settings?.model || null);
          setTtsRunning(true);
        } else {
          setActiveTtsModel(null);
          setTtsRunning(false);
        }
      } catch (_) {}
    };

    updateBackendInfo();
    const interval = setInterval(updateBackendInfo, 2000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [serverRunning, loadingModelId]);

  const checkActiveDownload = async () => {
    try {
      const status = await getDownloadProgress();
      if (status.active && status.filename) {
        startProgressPolling(status.filename);
      }
    } catch (e) {
      console.error("Check active download failed:", e);
    }
  };

  /**
   * Confirm a download actually reached the server as a running job.
   *
   * Called right after a start is accepted. If the job is already finished or gone
   * when we look, its error is shown here rather than being lost — the polling
   * loop only reports an error it happens to catch while a job is still tracked.
   */
  const watchDownloadStart = (filename, downloadId) => {
    setTimeout(async () => {
      try {
        const status = await getDownloadProgress();
        const jobs = Array.isArray(status.downloads) ? status.downloads : (status.filename ? [status] : []);
        const mine = jobs.find((job) =>
          (downloadId && job.id === downloadId) ||
          (filename && String(job.filename) === String(filename))
        );
        if (!mine) {
          // Gone without a trace: the server refused it, or it was cancelled.
          showAlert({
            title: "Download Not Running",
            message: `The server accepted "${filename}" but has no record of it. It may have been refused or cancelled. Check the model folder, then try again.`,
            danger: true,
          });
          return;
        }
        const failed = mine.error && !String(mine.error).toLowerCase().includes("cancelled");
        if (failed && !mine.active) {
          showAlert({ title: "Download Failed", message: mine.error, danger: true });
          return;
        }
        setDownloadSpeed(mine.active ? "Connecting…" : mine.speed || "");
      } catch (_) {
        // A failed check is not a failed download; the poller still reports.
      }
    }, 1500);
  };

  const downloadByUrl = async (url, expectedFilename, companion = null, options = {}) => {
    if (!options.skipExistingConfirm && allModelNames.includes(expectedFilename)) {
      if (!(await showConfirm({
        title: "Overwrite Model?",
        message: `"${expectedFilename}" is already downloaded. Do you want to download and overwrite it?`,
        confirmLabel: "Overwrite",
      }))) {
        return;
      }
    }

    const isTauriDesktop = typeof window !== "undefined" && window.__TAURI_INTERNALS__ !== undefined;

    if (!isTauriDesktop && !isLocalServerMode()) {
      showAlert({ title: "Server Required", message: "Model download requires the local server.", danger: true });
      return;
    }

    // Files the model cannot run without go first. Anything already on disk is
    // skipped, so a second model in the same family (Z-Image Q4 after Q8) does not
    // fetch the encoder a second time. `requiredFiles: []` on each queued entry is
    // what stops this from recursing.
    const required = (Array.isArray(options.requiredFiles) ? options.requiredFiles : [])
      .filter((file) => file?.url && file?.filename && !allModelNames.includes(file.filename));
    if (required.length > 0) {
      modelDownloadQueueRef.current = [
        ...required.map((file) => ({ url: file.url, filename: file.filename })),
        { url, filename: expectedFilename },
      ];
      const next = modelDownloadQueueRef.current.shift();
      return downloadByUrl(next.url, next.filename, null, {
        skipExistingConfirm: true,
        requiredFiles: [],
      });
    }

    try {
      pendingCompanionDownloadRef.current = companion;
      let res;
      if (activeModelType === "image") {
        res = await downloadModel(url);
      } else if (activeModelType === "text") {
        res = await downloadLlmModel(url, expectedFilename, companion);
      } else if (activeModelType === "speech") {
        res = await downloadSpeechModel(url, expectedFilename);
      } else {
        res = await downloadTtsModel(url, expectedFilename);
      }
      if (!res) {
        showAlert({
          title: "Download Not Started",
          message: "The local server did not answer. Check that it is running, then try again.",
          danger: true,
        });
        return;
      }
      if (!res.ok) {
        // The server explains every refusal and the client used to throw it away:
        // a 409 ("already downloading"), a 400 ("must end with .gguf"), or a
        // download that fails in its first second all left the screen unchanged,
        // which reads as "nothing happened".
        pendingCompanionDownloadRef.current = null;
        modelDownloadQueueRef.current = [];
        showAlert({
          title: "Download Not Started",
          message: res.error || "The server refused the download without saying why.",
          danger: true,
        });
        return;
      }
      if (res && res.ok) {
        if (!companion && res.projectorUrl && res.projectorFilename) {
          pendingCompanionDownloadRef.current = {
            url: res.projectorUrl,
            filename: res.projectorFilename,
          };
        }
        // A download that dies in its first second is gone before the first poll:
        // the job is already inactive when polling starts, so the "finished"
        // branch never sees its error and the UI just sits there. Watching for a
        // moment before declaring victory is what turns that into a real message.
        watchDownloadStart(expectedFilename, res.downloadId);
        startProgressPolling(expectedFilename);
      } else {
        pendingCompanionDownloadRef.current = null;
        showAlert({ title: "Download Failed", message: res.error || "Unknown error", danger: true });
      }
    } catch (err) {
      pendingCompanionDownloadRef.current = null;
      showAlert({ title: "Download Error", message: err.message, danger: true });
    }
  };

  const startProgressPolling = (modelId = "") => {
    if (modelId) setDownloadingModelId(modelId);
    if (downloadPollingRef.current) return;

    downloadPollingRef.current = setInterval(async () => {
      try {
        const status = await getDownloadProgress();
        const jobs = Array.isArray(status.downloads) ? status.downloads : (status.filename ? [status] : []);
        const byKey = {};
        jobs.forEach((job) => {
          const key = job.id || job.filename;
          if (key) byKey[key] = job;
        });
        setDownloadJobs(byKey);
        if (Array.isArray(status.partials)) setPartialDownloads(status.partials);

        const activeJobs = jobs.filter((job) => job.active);
        if (activeJobs.length > 0 || status.active) {
          const first = activeJobs[0] || status;
          setDownloadingModelId(first.filename || modelId || null);
          setDownloadProgress(status.progress === -1 ? 0 : (Number(status.progress) || Number(first.progress) || 0));
          setDownloadSpeed(status.speed || `${activeJobs.length} active`);
        } else {
          clearInterval(downloadPollingRef.current);
          downloadPollingRef.current = null;
          setDownloadingModelId(null);
          setDownloadProgress(status.progress === -1 ? 0 : (Number(status.progress) || 0));
          setDownloadSpeed(status.speed || "");
          if (status.error && !String(status.error).toLowerCase().includes("cancelled")) {
            showAlert({ title: "Download Failed", message: status.error, danger: true });
          } else {
            fetchModels();
            const companion = pendingCompanionDownloadRef.current;
            pendingCompanionDownloadRef.current = null;
            // Continue a staged set: the next required file, then the model itself.
            const queuedNext = modelDownloadQueueRef.current.shift();
            if (queuedNext) {
              setTimeout(() => {
                downloadByUrl(queuedNext.url, queuedNext.filename, null, {
                  skipExistingConfirm: true,
                  requiredFiles: [],
                });
              }, 400);
              return;
            }
            if (companion?.url && companion?.filename && !allModelNames.includes(companion.filename)) {
              setTimeout(() => {
                downloadByUrl(
                  companion.url,
                  companion.filename,
                  null,
                  { skipExistingConfirm: true }
                );
              }, 500);
            }
          }
        }
      } catch (e) {
        console.error("Polling error:", e);
      }
    }, 1000);
  };

  const handleUrlDownloadSubmit = async (e) => {
    e.preventDefault();
    if (!downloadUrl.trim()) return;

    let modelName = activeModelType === "image" ? "model.safetensors" : activeModelType === "text" ? "model.gguf" : activeModelType === "speech" ? "model.bin" : "model.json";
    try {
      const parsed = new URL(downloadUrl.trim());
      modelName = parsed.pathname.split("/").pop() || modelName;
    } catch (_) {
      showAlert({ title: "Invalid URL", message: "Please provide a valid HTTP/HTTPS link.", danger: true });
      return;
    }

    await downloadByUrl(downloadUrl.trim(), modelName);
    setDownloadUrl("");
  };

  // Why the new tab might not be on screen: /api/health compares the bundle the
  // server hands out with the checkout it runs from, and says so.
  useEffect(() => {
    let active = true;
    fetch("/api/health")
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (active && data) setBuildHealth(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const bundleCommit = buildHealth?.frontend?.shortCommit || "";
  const checkoutCommit = buildHealth?.source?.shortCommit || "";
  const uiIsStale = Boolean(buildHealth?.frontend?.stale === true);
  const backendNeedsRestart = Boolean(buildHealth?.restartRequired === true);

  const [restartingBackend, setRestartingBackend] = useState(false);

  /**
   * Ask the backend to restart, then reload this page against the new process.
   *
   * The server registers its routes at boot, so a `git pull` cannot reach a
   * process that is already running — this is the one request that can. It
   * replies before it exits, so the poll below starts while the new process is
   * still binding its port.
   */
  const restartBackend = async () => {
    if (restartingBackend) return;
    setRestartingBackend(true);
    try {
      await fetch("/api/restart", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Luke-Restart": "1" },
        body: JSON.stringify({ reason: "settings" }),
      });
    } catch (_) {
      // The connection dies when the process exits — that is the restart working.
    }
    for (let attempt = 0; attempt < 90; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      try {
        const response = await fetch("/api/health");
        if (!response.ok) continue;
        const payload = await response.json();
        if (payload?.restartRequired !== true) {
          window.location.reload();
          return;
        }
      } catch (_) {
        // still coming back up
      }
    }
    setRestartingBackend(false);
  };

  const reloadWithFreshServiceWorker = async () => {
    try {
      if (typeof navigator !== "undefined" && navigator.serviceWorker) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(registrations.map((registration) => registration.unregister()));
      }
    } catch (_) {
      // Reloading anyway is still better than nothing.
    }
    window.location.reload();
  };

  /**
   * Code AI. The catalog is computed by the server for this machine: weights
   * plus a KV cache big enough for an agent's own prompt, against the memory
   * that is really addressable. The tab downloads through the same pipeline as
   * every other text model, and the model it installs can be handed straight to
   * the Work slot instead of being hunted for again in the model picker.
   */
  const loadCodeCatalog = useCallback(async () => {
    setCodeCatalogBusy(true);
    setCodeCatalogError("");
    try {
      const data = await getCodingModels();
      if (data?.ok === false) throw new Error(data.error || "The catalog could not be read.");
      setCodeCatalog(data);
    } catch (err) {
      setCodeCatalogError(err.message || String(err));
    } finally {
      setCodeCatalogBusy(false);
    }
  }, []);

  useEffect(() => {
    if (activeModelType === "text" && textLibraryMode === "code" && !codeCatalog && !codeCatalogBusy) {
      loadCodeCatalog();
    }
  }, [activeModelType, textLibraryMode, codeCatalog, codeCatalogBusy, loadCodeCatalog]);

  const handleCodeModelDownload = async (model) => {
    if (!model.download?.url) {
      showAlert({
        title: "Search instead",
        message: `"${model.name}" has no verified download link in the catalog. Search Hugging Face for "${model.searchQuery || model.name}" in the Text AI tab and pick a GGUF quant.`,
      });
      return;
    }
    const quant = model.download.filename.split(/[-_.]/).find((part) => /^(i?q\d)/i.test(part)) || "";
    const confirmed = await showConfirm({
      title: "Download coding model?",
      message: `Download "${model.name}"${quant ? ` (${quant.toUpperCase()})` : ""} — about ${model.weightGb} GB? It will be served by LUKE's own llama.cpp, so Work keeps working offline.`,
      confirmLabel: "Download",
    });
    if (confirmed) {
      await downloadByUrl(model.download.url, model.download.filename);
    }
  };

  /**
   * Put a file into the Work slot and load it. `model` is either a catalog card
   * (its file, or the mirror of it, already on disk) or a bare filename from the
   * "local models" list — the Work slot only cares about the file and a window.
   */
  const handleUseCodeModelForWork = async (model) => {
    const filename = model.installed || model.filename || model.download?.filename;
    if (!filename) return;
    const contextSize = Number(model.contextTokens) > 0 ? Number(model.contextTokens) : 20000;
    const confirmed = await showConfirm({
      title: "Use this model for Work?",
      message: `Work will run on "${model.name}" at a ${contextSize.toLocaleString()}-token window and temperature 0.2. Chat keeps its own model, and switching tabs reloads between them.`,
      confirmLabel: "Use for Work",
    });
    if (!confirmed) return;
    setCodeWorkBusyId(model.id);
    try {
      const saved = await saveTextProfile("work", { model: filename, contextSize, temperature: 0.2 });
      if (saved?.ok === false) throw new Error(saved.error || "The Work slot could not be saved.");
      const activated = await activateTextProfile("work");
      if (activated?.ok === false) throw new Error(activated.error || "The model could not be loaded.");
      showAlert({
        title: "Work is ready",
        message: `"${model.name}" is now the Work model at ${contextSize.toLocaleString()} tokens. Switch to the Work tab and it will be serving the agent.`,
      });
      loadCodeCatalog();
    } catch (err) {
      showAlert({ title: "Could not set the Work model", message: err.message || String(err), danger: true });
    } finally {
      setCodeWorkBusyId("");
    }
  };

  const handleLibraryDownload = async (model) => {
    if (activeModelType === "speech") {
      const confirmed = await showConfirm({
        title: "Download Speech Model?",
        message: `Download "${model.name}" (${model.size || model.approxSize})?`,
        confirmLabel: "Download",
      });
      if (confirmed) {
        await downloadByUrl(model.url, model.filename);
      }
      return;
    }

    if (activeModelType === "tts") {
      const confirmed = await showConfirm({
        title: "Download TTS Model?",
        message: `Install "${model.name}"? Kokoro model files are cached on first generation.`,
        confirmLabel: "Install",
      });
      if (confirmed) {
        await downloadByUrl(model.id || model.url, model.filename);
      }
      return;
    }

    if (model.backendType === "openvino-npu") {
      const confirmed = await showConfirm({
        title: "Download OpenVINO Model?",
        message: `Download "${model.name}" (~${model.approxSize})? OpenVINO models are downloaded folder-by-folder via python script.`,
        confirmLabel: "Download",
      });
      if (!confirmed) return;
      try {
        await downloadOpenVinoModel(model.id);
        startProgressPolling(model.name);
      } catch (err) {
        showAlert({ title: "Download Failed", message: err.message, danger: true });
      }
      return;
    }

    const hasMainModel = modelNames.includes(model.filename);
    const hasProjector = !model.projectorFilename || allModelNames.includes(model.projectorFilename);
    if (hasMainModel && model.projectorUrl && model.projectorFilename && !hasProjector) {
      const confirmed = await showConfirm({
        title: "Download Vision Projector?",
        message: `"${model.name}" is downloaded, but image input needs the matching projector file (${model.projectorFilename}). Download it now?`,
        confirmLabel: "Download Projector",
      });
      if (confirmed) {
        await downloadByUrl(model.projectorUrl, model.projectorFilename, null, { skipExistingConfirm: true });
      }
      return;
    }

    const confirmed = await showConfirm({
      title: "Download Model?",
      message: model.requiredFiles?.length
        // Say three files, because that is what lands in app/models/ — "6.7 GB"
        // alone reads as one download and the extra files are then a surprise.
        ? `Download "${model.name}"? It is a set of ${model.requiredFiles.length + 1} files (~${model.approxSize}): this file plus ${model.requiredFiles.map((file) => file.label || file.filename).join(" and ")}. The other files download first.`
        : model.projectorUrl
          ? `Download "${model.name}" (~${model.approxSize}) and its required vision projector?`
          : `Download "${model.name}" (~${model.approxSize})?`,
      confirmLabel: "Download",
    });
    if (confirmed) {
      await downloadByUrl(
        model.url,
        model.filename,
        model.projectorUrl && model.projectorFilename
          ? { url: model.projectorUrl, filename: model.projectorFilename }
          : null,
        // A model that is a set of three files downloads the other two first.
        { requiredFiles: model.requiredFiles || [] }
      );
    }
  };

  const handleCancelDownload = async (filename = "") => {
    try {
      await cancelModelDownload(filename);
      if (!filename || downloadingModelId === filename) setDownloadingModelId(null);
      setDownloadProgress(0);
      setDownloadSpeed("");
    } catch (err) {
      console.error(err);
    }
  };

  const checkVramAndLoad = async (modelId, options = {}) => {
    if (!options.skipActiveGuard && blockLoadIfOtherRuntimeActive(modelId, "image")) {
      return;
    }

    const modelInfo = getLocalModelInfo(modelId);
    if (!modelInfo) {
      await performLoadModel(modelId);
      return;
    }

    const isOpenVinoSelected = constraints.backendType === "openvino-npu";
    const isOpenVinoModel = modelInfo.backendType === "openvino-npu";
    const isCoreMLModel = modelInfo.format === "CoreML" || modelInfo.backendType === "apple-npu";
    const isStandardWeights = /\.(safetensors|ckpt|gguf)$/i.test(modelId) || (!isOpenVinoModel && !isCoreMLModel);
    if (isOpenVinoSelected && isStandardWeights) {
      const gpuBackend = backendOptions?.options?.find((backend) =>
        ["vulkan", "cuda", "rocm", "metal"].includes(backend.id)
      );
      const cpuBackend = backendOptions?.options?.find((backend) => backend.id === "cpu");
      const targetBackend = gpuBackend || cpuBackend;

      if (!targetBackend) {
        await showAlert({
          title: "Switch Backend Required",
          message: `"${modelId}" is a standard weights file. OpenVINO NPU can only load downloaded OpenVINO model folders, and no GPU or CPU backend is currently installed.`,
          danger: true,
        });
        return;
      }

      const confirmed = await showConfirm({
        title: "Switch Accelerator?",
        message: `"${modelId}" cannot load on OpenVINO NPU. Switch to ${targetBackend.label} and load it there?`,
        confirmLabel: `Switch to ${targetBackend.label}`,
        cancelLabel: "Cancel",
      });
      if (!confirmed) return;

      const nextConstraints = {
        ...constraints,
        backendType: targetBackend.id,
        useGpu: targetBackend.id !== "cpu",
      };
      setConstraints(nextConstraints);
      await performLoadModel(modelId, nextConstraints);
      return;
    }

    const totalSizeBytes = Number(modelInfo.sizeBytes) || 0;
    if (totalSizeBytes <= 0) {
      await performLoadModel(modelId);
      return;
    }

    const freeVramGb = Number(telemetry.vram_total_gb - telemetry.vram_used_gb) || 0;
    const modelSizeGb = totalSizeBytes / (1024 ** 3);
    const hasNvidiaGpu = Boolean(telemetry.gpu_name && telemetry.gpu_name.toLowerCase().includes("nvidia"));
    
    const isCpuOnlyBackend = constraints.backendType === "cpu" || constraints.useGpu === false;

    if (hasNvidiaGpu && !isCpuOnlyBackend && modelInfo.backendType !== "openvino-npu" && modelInfo.format !== "CoreML") {
      const safetyMarginGb = 0.8;
      if (modelSizeGb + safetyMarginGb > freeVramGb) {
        setVramWarning({
          modelId,
          modelSizeGb,
          freeVramGb,
          totalVramGb: telemetry.vram_total_gb,
        });
        return;
      }
    }
    await performLoadModel(modelId);
  };

  const loadTextModel = async (modelId) => {
    setLoadingModelId(modelId);
    setModelLoadProgress({
      progress: 40,
      phase: "Reading the model from disk...",
      speed: "",
      current: 0,
      total: 0,
      model: modelId,
      backendMode: "",
      backendBinary: "",
      device: "",
      outlook: null,
    });
    try {
      // Asked before the load starts, not a minute into the spinner: the backend
      // measures the volume this file will be read from and answers with a
      // duration. The measurement is cached per file, so the load itself pays
      // nothing to ask again.
      try {
        const preflight = await getLlmLoadOutlook(modelId);
        if (preflight?.outlook) {
          setModelLoadProgress((prev) => (prev ? { ...prev, outlook: preflight.outlook } : prev));
        }
      } catch (_) {}
      setModelLoadProgress((prev) => (prev ? { ...prev, phase: "Starting llama.cpp server..." } : prev));
      const cores = textSettings?.threads || specs?.cpu_cores_physical || 4;
      const context = textSettings?.contextSize ?? 0;
      await startLlm(modelId, {
        threads: cores,
        contextSize: context,
        gpuLayers: -1,
        preferredBackend: textSettings?.preferredBackend
      });
      setActiveLlmModel(modelId);
      setLlmRunning(true);
    } catch (err) {
      showAlert({ title: "Model Load Failed", message: err.message || String(err), danger: true });
    } finally {
      setModelLoadProgress(null);
      setLoadingModelId(null);
    }
  };

  const loadSpeechModel = async (modelId) => {
    setLoadingModelId(modelId);
    setModelLoadProgress({
      progress: 30,
      phase: "Starting whisper.cpp speech runtime...",
      speed: "",
      current: 0,
      total: 0,
      model: modelId,
      backendMode: "",
      backendBinary: "",
      device: "",
    });
    try {
      await startSpeech(modelId, { threads: textSettings?.threads || specs?.cpu_cores_physical || 4 });
      setActiveSpeechModel(modelId);
      setSpeechRunning(true);
    } catch (err) {
      showAlert({ title: "Speech Model Load Failed", message: err.message || String(err), danger: true });
    } finally {
      setModelLoadProgress(null);
      setLoadingModelId(null);
    }
  };

  const loadTtsModel = async (modelId) => {
    setLoadingModelId(modelId);
    setModelLoadProgress({
      progress: 30,
      phase: "Starting Kokoro ONNX TTS runtime...",
      speed: "",
      current: 0,
      total: 0,
      model: modelId,
      backendMode: "",
      backendBinary: "",
      device: "",
    });
    try {
      await startTts(modelId);
      setActiveTtsModel(modelId);
      setTtsRunning(true);
    } catch (err) {
      showAlert({ title: "TTS Model Load Failed", message: err.message || String(err), danger: true });
    } finally {
      setModelLoadProgress(null);
      setLoadingModelId(null);
    }
  };

  const handleLoadModel = async (modelId) => {
    if (blockLoadIfOtherRuntimeActive(modelId, activeModelType)) {
      return;
    }

    if (activeModelType === "image") {
      await checkVramAndLoad(modelId);
    } else if (activeModelType === "text") {
      await loadTextModel(modelId);
    } else if (activeModelType === "speech") {
      await loadSpeechModel(modelId);
    } else {
      await loadTtsModel(modelId);
    }
  };

  const performLoadModel = async (modelId, forcedConstraints = null) => {
    const isTauriDesktop = typeof window !== "undefined" && window.__TAURI_INTERNALS__ !== undefined;
    const backendStatus = await getBackendStatus();
    const backendPort = backendStatus?.port || 8080;
    
    if (!isTauriDesktop && !isLocalServerMode()) {
      const isAlreadyRunning = await pingServer();
      const modelInfo = getLocalModelInfo(modelId);
      const isOpenVinoModel = modelInfo?.backendType === "openvino-npu";
      const cmd = isOpenVinoModel
        ? `Run the platform launcher and load "${modelId}" from AI Library on a configured Intel NPU machine.`
        : `.\\backend\\win\\vulkan\\sd-vulkan.exe --listen-port ${backendPort} --model .\\models\\${modelId} --threads 8`;
      
      if (isAlreadyRunning) {
        if (await showConfirm({ title: "Web Browser Mode", message: `To load "${modelId}" on the active GPU server, restart your terminal backend with:\n\n${cmd}\n\nUpdate the UI status anyway?`, confirmLabel: "Update UI" })) {
          setActiveModel(modelId);
          setServerRunning(true);
        }
      } else {
        if (await showConfirm({ title: "Backend Not Running", message: `C++ backend server is not running on port ${backendPort}.\n\nTo run locally, start:\n\n${cmd}\n\nProceed in Simulation Mode instead?`, confirmLabel: "Proceed" })) {
          setActiveModel(modelId);
          setServerRunning(false);
        }
      }
      return;
    }

    cancelLoadRef.current = false;
    setLoadingModelId(modelId);
    setModelLoadProgress({
      progress: 0,
      phase: "Starting backend...",
      speed: "",
      current: 0,
      total: 0,
      model: modelId,
      backendMode: "",
      backendBinary: "",
      device: "",
    });
    try {
      const modelInfo = getLocalModelInfo(modelId);
      const isCoreMLModel = modelInfo?.format === "CoreML" || modelInfo?.backendType === "apple-npu";
      const activeConstraints = forcedConstraints || constraints;
      const loadConstraints = isCoreMLModel
        ? {
            ...activeConstraints,
            backendType: "apple-npu",
            useGpu: true,
            width: 512,
            height: 512,
            steps: activeConstraints.steps || 20,
            cfgScale: Number(activeConstraints.cfgScale) > 1 ? activeConstraints.cfgScale : 7,
          }
        : modelInfo?.backendType === "openvino-npu"
        ? {
            ...activeConstraints,
            backendType: "openvino-npu",
            useGpu: true,
            width: activeConstraints.width >= 1024 ? 1024 : 512,
            height: activeConstraints.height >= 1024 ? 1024 : 512,
            steps: Math.max(1, Math.min(8, activeConstraints.steps || 4)),
            cfgScale: activeConstraints.cfgScale || 1,
          }
        : activeConstraints;
      
      const response = await startServer(modelId, loadConstraints);
      console.log(response);
      
      let isReady = false;
      let crashError = null;
      let readyStatus = null;
      const isOpenVinoModel = modelInfo?.backendType === "openvino-npu";
      const maxStartupPolls = (isOpenVinoModel || isCoreMLModel) ? 1200 : 240;
      for (let i = 0; i < maxStartupPolls; i++) {
        if (cancelLoadRef.current) {
          crashError = "Model load cancelled by the user.";
          break;
        }
        const status = await getBackendStatus();
        if (status.loading) {
          setModelLoadProgress({
            progress: status.loading.progress || 0,
            phase: status.loading.phase || "Loading model...",
            speed: status.loading.speed || "",
            current: status.loading.current || 0,
            total: status.loading.total || 0,
            model: status.loading.model || modelId,
            backendMode: status.loading.backendMode || status.settings?.backendMode || "",
            backendBinary: status.loading.backendBinary || status.settings?.backendBinary || "",
            device: status.loading.device || status.settings?.backendDevice || "",
          });
        }
        if (status.ready) {
          isReady = true;
          readyStatus = status;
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

      if (isReady) {
        const loadedModelId = readyStatus?.settings?.backendType === "openvino-npu"
          ? (readyStatus.settings.model || readyStatus.loading?.model || modelId)
          : modelId;
        setModelLoadProgress((prev) => ({
          ...(prev || {}),
          progress: 100,
          phase: "Model ready",
          speed: "",
          current: prev?.current || 0,
          total: prev?.total || 0,
          model: loadedModelId,
        }));
        setActiveModel(loadedModelId);
        setServerRunning(true);
      } else {
        throw new Error(crashError || `Model server failed to respond on port ${backendPort}.`);
      }
    } catch (e) {
      console.error("Failed to load model:", e);
      if (e.message !== "Model load cancelled by the user.") {
        showAlert({ title: "Model Load Failed", message: e.message || String(e), danger: true });
      }
    } finally {
      setTimeout(() => setModelLoadProgress(null), 800);
      setLoadingModelId(null);
    }
  };

  const handleUnloadThenLoad = async () => {
    const pendingLoad = pendingLoadModel;
    const nextModel = pendingLoad?.modelId;
    const targetType = pendingLoad?.targetType;
    setPendingLoadModel(null);
    await handleUnloadModel(pendingLoad?.activeRuntime);
    if (nextModel) {
      if (targetType === "image") {
        await checkVramAndLoad(nextModel, { skipActiveGuard: true });
      } else if (targetType === "text") {
        await loadTextModel(nextModel);
      } else if (targetType === "speech") {
        await loadSpeechModel(nextModel);
      } else if (targetType === "tts") {
        await loadTtsModel(nextModel);
      }
    }
  };

  const handleUnloadPendingOnly = async () => {
    const pendingLoad = pendingLoadModel;
    setPendingLoadModel(null);
    await handleUnloadModel(pendingLoad?.activeRuntime);
  };

  const handleUnloadModel = async (runtimeOverride = null) => {
    const runtime = runtimeOverride?.type ? runtimeOverride : getRuntimeForType(activeModelType);
    if (!runtime || isUnloading) return;

    if (runtime.type === "image") {
      if (isUnloading) return;
      setIsUnloading(true);
      setUnloadProgress({ progress: 10, phase: "Stopping backend process..." });

      const poll = setInterval(async () => {
        try {
          const status = await getBackendStatus();
          if (status.unloading?.active) {
            setUnloadProgress({
              progress: status.unloading.progress || 50,
              phase: status.unloading.phase || "Unloading model...",
            });
          } else {
            setUnloadProgress((prev) => ({
              progress: Math.min(95, prev.progress + 10),
              phase: prev.phase || "Unloading model...",
            }));
          }
        } catch (_) {}
      }, 300);

      try {
        await stopServer();
        setUnloadProgress({ progress: 100, phase: "Model unloaded" });
        setActiveModel(null);
        setPendingLoadModel(null);
        setServerRunning(false);
      } catch (e) {
        console.error(e);
        showAlert({ title: "Unload Failed", message: e.message || String(e), danger: true });
      } finally {
        clearInterval(poll);
        setTimeout(() => {
          setIsUnloading(false);
          setUnloadProgress({ progress: 0, phase: "" });
        }, 500);
      }
    } else if (runtime.type === "text") {
      setIsUnloading(true);
      setUnloadProgress({ progress: 50, phase: "Stopping llama.cpp backend process..." });
      try {
        await stopLlm();
        setActiveLlmModel(null);
        setLlmRunning(false);
      } catch (e) {
        showAlert({ title: "Unload Failed", message: e.message || String(e), danger: true });
      } finally {
        setIsUnloading(false);
        setUnloadProgress({ progress: 0, phase: "" });
      }
    } else if (runtime.type === "speech") {
      setIsUnloading(true);
      setUnloadProgress({ progress: 50, phase: "Stopping whisper.cpp speech runtime..." });
      try {
        await stopSpeech();
        setActiveSpeechModel(null);
        setSpeechRunning(false);
      } catch (e) {
        showAlert({ title: "Unload Failed", message: e.message || String(e), danger: true });
      } finally {
        setIsUnloading(false);
        setUnloadProgress({ progress: 0, phase: "" });
      }
    } else {
      setIsUnloading(true);
      setUnloadProgress({ progress: 50, phase: "Stopping Kokoro TTS runtime..." });
      try {
        await stopTts();
        setActiveTtsModel(null);
        setTtsRunning(false);
      } catch (e) {
        showAlert({ title: "Unload Failed", message: e.message || String(e), danger: true });
      } finally {
        setIsUnloading(false);
        setUnloadProgress({ progress: 0, phase: "" });
      }
    }
  };

  const handleDeleteModel = async (filename) => {
    if (await showConfirm({
      title: "Delete Model?",
      message: `Delete "${filename}" from your drive?`,
      confirmLabel: "Delete",
      danger: true,
    })) {
      try {
        if (activeModelType === "image") {
          await deleteModel(filename);
          if (activeModel === filename) {
            await handleUnloadModel();
          }
        } else if (activeModelType === "text") {
          await deleteLlmModel(filename);
          if (activeLlmModel === filename) {
            await handleUnloadModel();
          }
        } else if (activeModelType === "speech") {
          await deleteSpeechModel(filename);
          if (activeSpeechModel === filename) {
            await handleUnloadModel();
          }
        } else {
          await deleteTtsModel(filename);
          if (activeTtsModel === filename) {
            await handleUnloadModel();
          }
        }
        await fetchModels();
      } catch (err) {
        console.error("Failed to delete model:", err);
        showAlert({ title: "Delete Failed", message: err.message || String(err), danger: true });
      }
    }
  };

  const executeImport = async (sourcePath, displayName) => {
    const controller = new AbortController();
    setImportAbortController(controller);
    setImportProgress(0);
    setImportInfo({
      filename: displayName,
      speed: "0.0",
      eta: 0,
      status: "Initiating file copy..."
    });

    try {
      if (activeModelType === "image") {
        await importModelFile(sourcePath, (progressData) => {
          setImportProgress(Math.round(progressData.progress));
          setImportInfo({
            filename: progressData.filename,
            speed: progressData.speed_mb_s.toFixed(1),
            eta: Math.round(progressData.eta_secs),
            status: progressData.status
          });
        }, controller.signal);
      } else if (activeModelType === "text") {
        await importLlmModel(sourcePath, (progressData) => {
          setImportProgress(Math.round(progressData.progress));
          setImportInfo({
            filename: progressData.filename,
            speed: progressData.speed_mb_s.toFixed(1),
            eta: Math.round(progressData.eta_secs),
            status: progressData.status
          });
        }, controller.signal);
      } else if (activeModelType === "speech") {
        await importSpeechModel(sourcePath, (progressData) => {
          setImportProgress(Math.round(progressData.progress));
          setImportInfo({
            filename: progressData.filename,
            speed: progressData.speed_mb_s.toFixed(1),
            eta: Math.round(progressData.eta_secs),
            status: progressData.status
          });
        }, controller.signal);
      } else {
        await importTtsModel(sourcePath, (progressData) => {
          setImportProgress(Math.round(progressData.progress));
          setImportInfo({
            filename: progressData.filename,
            speed: progressData.speed_mb_s.toFixed(1),
            eta: Math.round(progressData.eta_secs),
            status: progressData.status
          });
        }, controller.signal);
      }

      await fetchModels();
    } catch (err) {
      console.error("Import failed:", err);
      if (err.name !== "AbortError") {
        showAlert({ title: "Import Failed", message: err.message || String(err), danger: true });
      }
    } finally {
      setImportProgress(null);
      setImportAbortController(null);
    }
  };

  const handleCancelImport = () => {
    if (importAbortController) {
      importAbortController.abort();
    }
  };

  const handleImportFile = (e) => {
    const file = e.target.files[0];
    if (file) {
      executeImport(file, file.name);
    }
    e.target.value = "";
  };

  const isUrlDownloading = activeDownloadJobs.length > 0;

  return (
    <div className="workspace-area">
      <div className="workspace-title-section">
        <h2 className="workspace-title">AI Library</h2>
        <p className="workspace-subtitle">
          Manage local files and download recommended weights directly to your local models folder.
        </p>
      </div>

      {/* Tab Selector for Image vs Text */}
      <div style={{ display: "flex", gap: "12px", borderBottom: "1px solid var(--border-color)", paddingBottom: "16px", marginBottom: "20px" }}>
        <button
          className={`m3-btn ${activeModelType === "image" ? "m3-btn-filled" : "m3-btn-outlined"}`}
          onClick={() => setActiveModelType("image")}
          style={{ height: "40px", padding: "0 20px" }}
        >
          Image Models (SD)
        </button>
        <button
          className={`m3-btn ${activeModelType === "text" && textLibraryMode !== "code" ? "m3-btn-filled" : "m3-btn-outlined"}`}
          onClick={() => {
            setActiveModelType("text");
            setTextLibraryMode("text");
          }}
          style={{ height: "40px", padding: "0 20px" }}
        >
          Text Models (GGUF)
        </button>
        {/* Coding models are GGUF models too — the same llama.cpp runtime, the
            same folder, the same download — so this tab is not a fifth runtime:
            it is that runtime with the coding catalog selected, which is where
            the models Work runs on live. */}
        <button
          className={`m3-btn ${activeModelType === "text" && textLibraryMode === "code" ? "m3-btn-filled" : "m3-btn-outlined"}`}
          onClick={() => {
            setActiveModelType("text");
            setTextLibraryMode("code");
          }}
          style={{ height: "40px", padding: "0 20px" }}
        >
          Code Models (GGUF)
        </button>
        <button
          className={`m3-btn ${activeModelType === "speech" ? "m3-btn-filled" : "m3-btn-outlined"}`}
          onClick={() => setActiveModelType("speech")}
          style={{ height: "40px", padding: "0 20px" }}
        >
          Speech Models (Whisper + Thai)
        </button>
        <button
          className={`m3-btn ${activeModelType === "tts" ? "m3-btn-filled" : "m3-btn-outlined"}`}
          onClick={() => setActiveModelType("tts")}
          style={{ height: "40px", padding: "0 20px" }}
        >
          TTS Models (Kokoro)
        </button>
      </div>



      {(uiIsStale || backendNeedsRestart) && (
        <div className="library-build-warning" role="status">
          <AlertTriangle size={18} />
          <div>
            <strong>{uiIsStale ? "This screen is older than the app on disk" : "The server is older than the app on disk"}</strong>
            <span>
              {uiIsStale
                ? `The interface was built from ${bundleCommit || "an older commit"}, but this folder is at ${checkoutCommit || "a newer one"}. A tab added since then cannot appear until the frontend is rebuilt.`
                : `The running server loaded ${buildHealth?.process?.shortCommit || "an older commit"}, but this folder is at ${checkoutCommit || "a newer one"}. New endpoints answer 404 until it restarts.`}
            </span>
            <code>
              {uiIsStale
                ? "npm --prefix app/frontend run build  →  restart the app  →  hard reload"
                : "restart the app (the backend reloads from this folder)"}
            </code>
          </div>
          {backendNeedsRestart && !uiIsStale && (
            <button
              type="button"
              className="m3-btn m3-btn-filled"
              style={{ height: "34px", padding: "0 14px" }}
              onClick={restartBackend}
              disabled={restartingBackend}
              title="Stop the backend and let the launcher start it again from this folder"
            >
              <RefreshCw size={14} />
              <span>{restartingBackend ? "Restarting…" : "Restart backend"}</span>
            </button>
          )}
          <button
            type="button"
            className="m3-btn m3-btn-tonal"
            style={{ height: "34px", padding: "0 14px" }}
            onClick={reloadWithFreshServiceWorker}
            title="Unregister the cached app shell and reload this page"
          >
            <RefreshCw size={14} />
            <span>Reload UI</span>
          </button>
        </div>
      )}

      {/* Loaded models overview — several runtimes can be resident at once */}
      {loadedModels.length > 0 && (
        <div className="library-loaded-models">
          <div className="library-loaded-heading">
            <div>
              <strong>Loaded models ({loadedModels.length})</strong>
              <span>โมเดลเหล่านี้โหลดอยู่พร้อมกัน — นำออกเฉพาะตัวที่ต้องการได้เลย</span>
            </div>
            <button
              className="m3-btn m3-btn-outlined"
              onClick={handleUnloadAllRuntimes}
              disabled={isUnloading}
              style={{ height: "34px", padding: "0 14px" }}
            >
              Unload all
            </button>
          </div>

          <div className="library-loaded-list">
            {loadedModels.map((runtime) => (
              <div key={`${runtime.type}:${runtime.model}`} className="library-loaded-item">
                <span className={`library-loaded-dot ${runtime.ready ? "ready" : ""}`} />
                <span className="library-loaded-type">{runtime.label}</span>
                <span className="library-loaded-name" title={runtime.model}>{runtime.model}</span>
                <button
                  className="m3-btn m3-btn-error"
                  onClick={() => handleUnloadRuntime(runtime)}
                  disabled={isUnloading}
                  style={{ height: "28px", padding: "0 10px", marginLeft: "auto" }}
                >
                  Unload
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Memory budget — how much RAM / VRAM the loaded models are using */}
      {memoryBudget && memoryBudget.enabled !== false && (
        <div className="library-memory-budget">
          <div className="library-memory-heading">
            <strong>Memory budget</strong>
            <span>
              โมเดลที่โหลดอยู่ {memoryBudget.residentGb || 0} GB · ว่างประมาณ {memoryBudget.availableGb || 0} GB จาก {memoryBudget.totalRamGb || 0} GB
              {memoryBudget.unifiedMemory ? " (หน่วยความจำรวม Apple Silicon)" : ""}
            </span>
          </div>

          <div className="library-memory-bars">
            <div className="library-memory-row">
              <span className="library-memory-label">RAM</span>
              <div className="library-memory-track">
                <div
                  className={`library-memory-fill ${memoryBudget.blocking ? "danger" : (memoryBudget.warnings || []).length ? "warning" : ""}`}
                  style={{ width: `${Math.min(100, Math.round((((memoryBudget.residentGb || 0) + (memoryBudget.estimateGb || 0)) / Math.max(0.1, memoryBudget.totalRamGb || 1)) * 100))}%` }}
                />
              </div>
              <span className="library-memory-value">
                {Math.round(((memoryBudget.residentGb || 0) + (memoryBudget.estimateGb || 0)) * 100) / 100} / {memoryBudget.totalRamGb || 0} GB
                {(memoryBudget.estimateGb || 0) > 0 ? ` (+${memoryBudget.estimateGb} GB ที่กำลังโหลด)` : ""}
              </span>
            </div>

            {memoryBudget.gpu && !memoryBudget.unifiedMemory && (
              <div className="library-memory-row">
                <span className="library-memory-label">VRAM</span>
                <div className="library-memory-track">
                  <div
                    className={`library-memory-fill ${memoryBudget.blocking?.code === "GPU_MEMORY_BUDGET_EXCEEDED" ? "danger" : (memoryBudget.warnings || []).some((w) => w.code === "GPU_MEMORY_BUDGET") ? "warning" : ""}`}
                    style={{ width: `${Math.min(100, Math.round((((memoryBudget.gpu.residentGb || 0) + (memoryBudget.gpu.requiredGb || 0)) / Math.max(0.1, memoryBudget.gpu.totalGb || 1)) * 100))}%` }}
                  />
                </div>
                <span className="library-memory-value">
                  {Math.round(((memoryBudget.gpu.residentGb || 0) + (memoryBudget.gpu.requiredGb || 0)) * 100) / 100} / {memoryBudget.gpu.totalGb || 0} GB
                </span>
              </div>
            )}

            {memoryBudget.unifiedMemory && (
              <div className="library-memory-note">
                VRAM ใช้หน่วยความจำร่วมกับ RAM (Apple Silicon) จึงตรวจสอบจาก RAM ก้อนเดียว
              </div>
            )}

            {(memoryBudget.maxModelGb || 0) > 0 && (
              <div className="library-memory-note">
                โหลดโมเดลเพิ่มได้สูงสุดประมาณ {memoryBudget.maxModelGb} GB
              </div>
            )}

            {(memoryBudget.poolGb || 0) > 0 && (
              <div className="library-memory-note">
                งบรวมสำหรับโมเดล {memoryBudget.poolGb} GB{" "}
                {memoryBudget.poolDetail?.source === "measured"
                  ? "(อ่านค่าจริงจาก Metal)"
                  : memoryBudget.poolDetail?.unified && memoryBudget.poolDetail?.ratio
                    ? `(ประมาณการ: RAM ${memoryBudget.poolDetail.totalRamGb} GB × ${Math.round(memoryBudget.poolDetail.ratio * 100)}% ที่ Metal ยอมให้จอง − ${memoryBudget.poolDetail.reserveGb} GB สำรอง)`
                    : memoryBudget.poolDetail
                      ? `(RAM รวม ${memoryBudget.poolDetail.totalRamGb} GB − ${memoryBudget.poolDetail.reserveGb} GB สำรอง)`
                      : "(ประมาณการ)"}
                {memoryBudget.calibration?.recentIncidents > 0
                  ? ` · หักเพิ่ม ${Math.min(2, memoryBudget.calibration.recentIncidents * 0.5)} GB หลังเครื่องเคยหน่วยความจำไม่พอ ${memoryBudget.calibration.recentIncidents} ครั้ง`
                  : ""}
              </div>
            )}

            {(memoryBudget.resident || []).length > 0 && (
              <div className="library-memory-note">
                ที่ใช้อยู่ตอนนี้: {(memoryBudget.resident || []).map((entry) => `${entry.label} ${entry.gb} GB`).join(" · ")}
                {(memoryBudget.poolDetail?.overBudgetGb || 0) > 0
                  ? ` — เกินงบไป ${memoryBudget.poolDetail.overBudgetGb} GB แล้ว macOS จึงบีบอัดหน่วยความจำให้ ยังใช้งานได้ แต่จะโหลดโมเดลใหม่เพิ่มไม่ได้จนกว่าจะปล่อยตัวใดตัวหนึ่ง`
                  : ""}
              </div>
            )}
          </div>

          {(memoryBudget.warnings || []).length > 0 && (
            <div className="library-memory-warnings">
              {memoryBudget.warnings.map((warning) => (
                <span
                  key={warning.code || warning.message}
                  className={`library-memory-warning ${warning.severity === "danger" ? "danger" : ""}`}
                >
                  {warning.message}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Active Model Status Tonal Box */}
      {activeModelType === "image" && activeModel && (
        <div className="m3-card" style={{ borderLeft: "4px solid var(--md-sys-color-primary)", background: "var(--md-sys-color-primary-container)", color: "var(--md-sys-color-on-primary-container)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <h4 style={{ fontWeight: 700 }}>Active Model: {activeModel}</h4>
              <p style={{ fontSize: "0.85rem", marginTop: "2px", opacity: 0.9 }}>
                The local C++ stable-diffusion server is running. Real-time telemetry is displaying performance status in the top bar.
              </p>
              {canOfferImageCache && (
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px", marginTop: "10px" }}>
                  <CacheCopyOffer
                    estimateSeconds={null}
                    plan={imageCachePlan}
                    copy={cacheCopy && cacheCopy.model === activeModel ? cacheCopy : null}
                    onCopy={() => copyModelToInternalDisk(activeModel, "image")}
                  />
                </div>
              )}
              {(backendInfo.backendMode || backendInfo.backendDevice || backendInfo.backendBinary) && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "10px" }}>
                  {backendInfo.backendMode && (
                    <span className="status-chip" style={{ cursor: "default" }}>
                      <HardDrive size={14} />
                      <span>Loaded on {backendInfo.backendMode}</span>
                    </span>
                  )}
                  {backendInfo.backendDevice && (
                    <span className="status-chip" style={{ cursor: "default" }}>
                      <span>{backendInfo.backendDevice}</span>
                    </span>
                  )}
                  {backendInfo.backendBinary && (
                    <span className="status-chip" style={{ cursor: "default" }}>
                      <span>{backendInfo.backendBinary}</span>
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {activeModelType === "text" && activeLlmModel && (
        <div className="m3-card" style={{ borderLeft: "4px solid var(--md-sys-color-primary)", background: "var(--md-sys-color-primary-container)", color: "var(--md-sys-color-on-primary-container)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <h4 style={{ fontWeight: 700 }}>Active Text Model: {activeLlmModel}</h4>
              <p style={{ fontSize: "0.85rem", marginTop: "2px", opacity: 0.9 }}>
                The local C++ llama.cpp server is running. Chat requests can be sent via the Text Chat interface.
              </p>
              {backendInfo.llmLastLoad?.message && (
                <p style={{ fontSize: "0.8rem", marginTop: "4px", opacity: 0.85 }}>
                  {backendInfo.llmLastLoad.message}
                </p>
              )}
              {canOfferCache && (
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px", marginTop: "10px" }}>
                  <CacheCopyOffer
                    estimateSeconds={backendInfo.llmLoadOutlook?.estimatedSeconds || null}
                    plan={cachePlanForActive}
                    copy={cacheCopy && cacheCopy.model === activeLlmModel ? cacheCopy : null}
                    onCopy={() => copyModelToInternalDisk(activeLlmModel, "text")}
                  />
                </div>
              )}
              {backendInfo.llmBackendMode && (
                <div style={{ display: "flex", gap: "8px", marginTop: "8px", flexWrap: "wrap" }}>
                  <span className="status-chip" style={{ cursor: "default", background: "rgba(255,255,255,0.15)", color: "inherit", border: "1px solid rgba(255,255,255,0.2)" }}>
                    <span>{backendInfo.llmBackendMode}</span>
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {activeModelType === "speech" && (
        <div className="m3-card" style={{ borderLeft: "4px solid var(--md-sys-color-primary)", marginBottom: "16px" }}>
          <h4 style={{ fontWeight: 700, marginBottom: "6px" }}>Thai Speech Support / รองรับภาษาไทย</h4>
          <p style={{ fontSize: "0.86rem", color: "var(--md-sys-color-on-surface-variant)", marginBottom: "8px" }}>
            Use a Thai-labeled Whisper model, then choose <strong>Thai / ภาษาไทย</strong> in Speech Transcriber for better Thai transcription accuracy.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
            <span className="status-chip" style={{ cursor: "default" }}>Recommended: Whisper Small Thai</span>
            <span className="status-chip" style={{ cursor: "default" }}>Language Code: th</span>
            <span className="status-chip" style={{ cursor: "default" }}>Folder: app/speech-models/</span>
          </div>
        </div>
      )}

      {activeModelType === "speech" && activeSpeechModel && (
        <div className="m3-card" style={{ borderLeft: "4px solid var(--md-sys-color-primary)", background: "var(--md-sys-color-primary-container)", color: "var(--md-sys-color-on-primary-container)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <h4 style={{ fontWeight: 700 }}>Active Speech Model: {activeSpeechModel}</h4>
              <p style={{ fontSize: "0.85rem", marginTop: "2px", opacity: 0.9 }}>
                The local whisper.cpp runtime is ready. Speech Transcriber can process WAV recordings and uploads.
              </p>
              {backendInfo.speechBackendMode && (
                <div style={{ display: "flex", gap: "8px", marginTop: "8px", flexWrap: "wrap" }}>
                  <span className="status-chip" style={{ cursor: "default", background: "rgba(255,255,255,0.15)", color: "inherit", border: "1px solid rgba(255,255,255,0.2)" }}>
                    <span>{backendInfo.speechBackendMode}</span>
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {activeModelType === "tts" && activeTtsModel && (
        <div className="m3-card" style={{ borderLeft: "4px solid var(--md-sys-color-primary)", background: "var(--md-sys-color-primary-container)", color: "var(--md-sys-color-on-primary-container)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <h4 style={{ fontWeight: 700 }}>Active TTS Model: {activeTtsModel}</h4>
              <p style={{ fontSize: "0.85rem", marginTop: "2px", opacity: 0.9 }}>
                The local Kokoro ONNX runtime is ready. Text to Speech can generate WAV narration.
              </p>
              {backendInfo.ttsBackendMode && (
                <div style={{ display: "flex", gap: "8px", marginTop: "8px", flexWrap: "wrap" }}>
                  <span className="status-chip" style={{ cursor: "default", background: "rgba(255,255,255,0.15)", color: "inherit", border: "1px solid rgba(255,255,255,0.2)" }}>
                    <span>{backendInfo.ttsBackendMode}</span>
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Loading Progress Bar */}
      {modelLoadProgress && (
        <div className="m3-card" style={{ borderLeft: "4px solid var(--md-sys-color-primary)", marginTop: "24px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h4 style={{ fontWeight: 600 }}>Loading Weights: {modelLoadProgress.model}</h4>
            <button className="m3-btn m3-btn-error" style={{ height: "34px", padding: "0 14px" }} onClick={handleCancelLoad}>
              <Square size={14} />
              <span>Cancel Load</span>
            </button>
          </div>
          <div className="model-progress-section" style={{ margin: "12px 0 6px 0" }}>
            <div className="model-progress-label">
              <span>
                {modelLoadProgress.phase}
                {modelLoadProgress.speed ? ` (${modelLoadProgress.speed})` : ""}
              </span>
              <span>
                {modelLoadProgress.total > 0
                  ? `Loaded ${modelLoadProgress.current} / ${modelLoadProgress.total} tensors`
                  : `${Math.round(modelLoadProgress.progress)}%`}
              </span>
            </div>
            <div className="model-progress-bar">
              <div className="model-progress-fill" style={{ width: `${Math.min(100, Math.max(0, modelLoadProgress.progress))}%`, transition: "width 0.2s ease" }}></div>
            </div>
            {modelLoadProgress.outlook?.message && (
              <div style={{
                marginTop: "10px", fontSize: "0.78rem", lineHeight: 1.5,
                color: modelLoadProgress.outlook.level === "warn" ? "var(--md-sys-color-error)" : "var(--md-sys-color-outline)",
              }}>
                {modelLoadProgress.outlook.message}
              </div>
            )}
            {(modelLoadProgress.backendMode || modelLoadProgress.device) && (
              <div style={{ fontSize: "0.75rem", color: "var(--md-sys-color-outline)", marginTop: "6px", lineHeight: "1.4" }}>
                <div>
                  Initializing {modelLoadProgress.backendMode || "backend"}
                  {modelLoadProgress.device ? ` • ${modelLoadProgress.device}` : ""}
                </div>
                {(modelLoadProgress.backendMode === "Apple NPU" || modelLoadProgress.backendMode === "Apple Neural Engine (NPU)") && (
                  <div style={{ color: "var(--md-sys-color-primary)", marginTop: "4px", fontWeight: "500" }}>
                    ⚠️ Note: The first time loading this model, compilation on the Apple Neural Engine (NPU) can take 3–4 minutes. Subsequent loads will be almost instant.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Unloading Progress Bar */}
      {isUnloading && activeModelType === "image" && (
        <div className="m3-card" style={{ borderLeft: "4px solid var(--md-sys-color-error)", marginTop: "24px" }}>
          <h4 style={{ fontWeight: 600 }}>{unloadProgress.phase || "Unloading active model..."}</h4>
          <div className="model-progress-section" style={{ margin: "12px 0 0 0" }}>
            <div className="model-progress-bar">
              <div className="model-progress-fill" style={{ width: `${unloadProgress.progress}%`, background: "var(--md-sys-color-error)", transition: "width 0.15s ease" }}></div>
            </div>
          </div>
        </div>
      )}

      {activeModelType === "text" && (
        <div className="m3-card" style={{ marginTop: "24px", marginBottom: "16px" }}>
          <div className="workspace-title-section" style={{ marginBottom: "14px" }}>
            <h3 className="m3-card-title">{isCodeLibrary ? "Code Model Context Window" : "Text Model Context Window"}</h3>
            <span className="settings-value-badge">{contextWindow.toLocaleString()} / {contextCeiling.toLocaleString()}</span>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "auto 1fr auto", gap: "12px", alignItems: "center" }}>
            <button
              type="button"
              className="m3-btn m3-btn-tonal"
              style={{ height: "38px", minWidth: "44px", padding: "0 14px" }}
              onClick={() => adjustContextWindow(-512)}
              disabled={contextWindow <= 0}
              title="Decrease context by 512"
            >
              −
            </button>
            <input
              type="range"
              className="m3-slider"
              min="0"
              max={String(contextCeiling)}
              step="512"
              value={contextWindow}
              onChange={(event) => updateContextWindow(event.target.value)}
              style={getSliderStyle(contextWindow, 0, contextCeiling)}
            />
            <button
              type="button"
              className="m3-btn m3-btn-filled"
              style={{ height: "38px", minWidth: "44px", padding: "0 14px" }}
              onClick={() => adjustContextWindow(512)}
              disabled={contextWindow >= contextCeiling}
              title="Increase context by 512"
            >
              +
            </button>
          </div>

          <div style={{ display: "flex", gap: "10px", alignItems: "center", marginTop: "12px", flexWrap: "wrap" }}>
            <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "0.85rem", color: "var(--md-sys-color-on-surface-variant)" }}>
              Context
              <input
                type="number"
                min="0"
                max={String(contextCeiling)}
                step="512"
                value={contextWindow}
                onChange={(event) => updateContextWindow(event.target.value)}
                style={{ width: "120px", height: "34px", borderRadius: "10px", border: "1px solid var(--md-sys-color-outline-variant)", background: "var(--md-sys-color-surface)", color: "var(--md-sys-color-on-surface)", padding: "0 10px" }}
              />
            </label>
            <button type="button" className="m3-btn m3-btn-text" onClick={() => updateContextWindow(0)}>Auto / 0</button>
            <button type="button" className="m3-btn m3-btn-text" onClick={() => updateContextWindow(4096)}>4,096</button>
            <button type="button" className="m3-btn m3-btn-text" onClick={() => updateContextWindow(8192)}>8,192</button>
            <button type="button" className="m3-btn m3-btn-text" onClick={() => updateContextWindow(12000)}>12,000</button>
            <button type="button" className="m3-btn m3-btn-text" onClick={() => updateContextWindow(contextCeiling)}>{contextCeiling.toLocaleString()}</button>
          </div>

          <p className="settings-option-desc" style={{ marginTop: "10px" }}>
            This value is saved to Text Chat settings and sent when loading GGUF text models. 0 keeps automatic/default context; maximum is capped at {contextCeiling.toLocaleString()} tokens, the ceiling the server runs with.
          </p>
        </div>
      )}

      {/* Detected Local Models Section */}
      <div className="m3-card" style={{ marginTop: "24px" }}>
        <h3 className="m3-card-title">
          <Database size={18} style={{ color: "var(--md-sys-color-primary)" }} />
          Local {localModelTypeLabel} Models ({displayedLocalModels.length})
        </h3>
        
        {isLoadingModels ? (
          <div style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: "10px", padding: "24px 0", color: "var(--md-sys-color-outline)" }}>
            <RefreshCw className="progress-spinner" size={16} />
            <span style={{ fontSize: "0.9rem" }}>Scanning models folder...</span>
          </div>
        ) : displayedLocalModels.length === 0 ? (
          <p style={{ fontSize: "0.9rem", color: "var(--md-sys-color-outline)", textAlign: "center", padding: "16px 0" }}>
            {activeModelType === "image"
              ? "No image models detected in app/models/. Download from the library below or import a file."
              : isCodeLibrary
              ? "No code models detected in app/llm-models/. Download from the Code Model Library below or import a .gguf file."
              : activeModelType === "text"
              ? "No text models detected in app/llm-models/. Download from the library below or import a file."
              : activeModelType === "speech"
              ? "No speech models detected in app/speech-models/. Download from the library below or import a .bin file."
              : "No TTS models detected in app/tts-models/. Install Kokoro from the library below or import a .json manifest."}
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {displayedLocalModels.map((model) => {
              const filename = model.filename;
              const isActive = activeModelType === "image" ? activeModel === filename : activeModelType === "text" ? activeLlmModel === filename : activeModelType === "speech" ? activeSpeechModel === filename : activeTtsModel === filename;
              // A file the server has already found unloadable: the header says
              // so, so the button does not pretend otherwise.
              const integrityIssue = model.integrity && model.integrity.checked && model.integrity.ok === false
                ? model.integrity
                : null;
              // The backend said it does not know this architecture, the last
              // time this same binary was asked. Said here, before the click —
              // not to refuse it, because an upgraded backend answers
              // differently and the ledger retires itself.
              const backendLimit = model.backendLimit || null;
              
              return (
                <div 
                  key={filename} 
                  style={{ 
                    display: "flex", 
                    justifyContent: "space-between", 
                    alignItems: "center", 
                    padding: "12px 16px", 
                    background: isActive ? "var(--md-sys-color-primary-container)" : "var(--md-sys-color-surface-variant)",
                    color: isActive ? "var(--md-sys-color-on-primary-container)" : "var(--md-sys-color-on-surface-variant)",
                    borderRadius: "var(--md-shape-corner-medium)",
                    border: "1px solid var(--md-sys-color-outline-variant)"
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                    <span style={{ fontWeight: 600, fontSize: "0.95rem" }}>{filename}</span>
                    {integrityIssue ? (
                      <span style={{ fontSize: "0.75rem", color: "var(--md-sys-color-error)" }}>
                        ⚠ This file cannot load — {integrityIssue.reason}
                      </span>
                    ) : null}
                    {!integrityIssue && backendLimit ? (
                      <span
                        style={{ fontSize: "0.75rem", color: "var(--md-sys-color-tertiary)" }}
                        title={backendLimit.message}
                      >
                        ⚠ This backend may not load it — it reported it does not know the "{backendLimit.architecture}" architecture. Update the text backend, or pick another model.
                      </span>
                    ) : null}
                    <span style={{ fontSize: "0.75rem", opacity: 0.8 }}>
                      {activeModelType === "image"
                        ? (model.backendType === "openvino-npu" ? "OpenVINO NPU Model" : model.format || "Local Weights File")
                        : activeModelType === "text"
                        ? `llama.cpp GGUF Model • Context ${contextWindow.toLocaleString()} / ${contextCeiling.toLocaleString()}`
                        : activeModelType === "speech"
                        ? `${model.language || "Whisper"} Model`
                        : "Kokoro ONNX Model"
                      } • {model.size || formatBytes(model.sizeBytes)}
                      {model.modelSet?.complete
                        ? ` • ${model.setFileCount} files`
                        : model.modelSet
                          ? ` • needs ${model.modelSet.missing.length} more file${model.modelSet.missing.length === 1 ? "" : "s"}`
                          : ""}
                    </span>
                  </div>
                  
                  <div style={{ display: "flex", gap: "8px" }}>
                    {activeModelType === "text" && textLibraryMode === "code" && (
                      <button
                        className="m3-btn m3-btn-tonal"
                        style={{ height: "36px", padding: "0 14px" }}
                        onClick={() => handleUseCodeModelForWork({ id: filename, name: filename, filename })}
                        disabled={codeWorkBusyId === filename}
                        title="Make this the Work model and load it"
                      >
                        {codeWorkBusyId === filename ? <RefreshCw className="progress-spinner" size={14} /> : <Bot size={14} />}
                        <span>{codeWorkBusyId === filename ? "Loading" : "Use for Work"}</span>
                      </button>
                    )}
                    {isActive ? (
                      <button className="m3-btn m3-btn-error" style={{ height: "36px", padding: "0 16px" }} onClick={() => handleUnloadModel()} disabled={isUnloading}>
                        {isUnloading ? <RefreshCw className="progress-spinner" size={14} /> : <Trash2 size={14} />}
                        <span>{isUnloading ? "Unloading" : "Unload"}</span>
                      </button>
                    ) : (
                      <>
                        <button 
                          className="m3-btn m3-btn-filled" 
                          style={{ height: "36px", padding: "0 16px" }} 
                          onClick={() => handleLoadModel(filename)}
                          disabled={isBusy || Boolean(integrityIssue)}
                          title={integrityIssue ? integrityIssue.reason : backendLimit ? backendLimit.message : "Load this model"}
                        >
                          {loadingModelId === filename ? (
                            <RefreshCw className="progress-spinner" size={14} />
                          ) : (
                            <Database size={14} />
                          )}
                          <span>{loadingModelId === filename ? "Loading" : "Load"}</span>
                        </button>
                        <button
                          className="m3-btn m3-btn-error"
                          style={{ height: "36px", width: "36px", padding: 0, minWidth: "36px" }}
                          onClick={() => handleDeleteModel(filename)}
                          disabled={isBusy}
                          title="Delete from models folder"
                        >
                          <Trash2 size={14} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="workspace-title-section" style={{ marginTop: "32px", marginBottom: "16px" }}>
        <h3 className="m3-card-title">
          <Library size={20} style={{ color: "var(--md-sys-color-primary)" }} />
          {textLibraryMode === "code" && activeModelType === "text" ? "Code Model Library" : activeModelType === "text" ? "AI Library" : activeModelType === "speech" ? "Speech Model Library" : activeModelType === "tts" ? "TTS Model Library" : "Model Library"}
        </h3>
      </div>

      {activeModelType === "text" && (
        <div className="ai-library-section-tabs" role="tablist" aria-label="AI Library sections">
          {TEXT_LIBRARY_SECTIONS.map((section) => (
            <button
              key={section.id}
              type="button"
              className={`model-filter-chip ${textLibraryMode === section.id ? "selected" : ""}`}
              onClick={() => {
                setTextLibraryMode(section.id);
                if (section.id === "vision") setSelectedFilters(["vision"]);
                else if (section.id !== "text") setSelectedFilters([]);
              }}
              aria-selected={textLibraryMode === section.id}
            >
              {section.label}
            </button>
          ))}
        </div>
      )}


      {activeModelType === "text" && textLibraryMode === "code" && (() => {
        const machine = codeCatalog?.machine || {};
        const pick = codeCatalog?.pick || null;
        const models = codeCatalog?.models || [];
        const verdictMeta = (verdict) => verdict === "recommended"
          ? { label: "Fits this machine", className: "ready" }
          : verdict === "tight"
            ? { label: "Tight — small window", className: "warning" }
            : { label: "Needs more memory", className: "blocked" };
        return (
          <section className="code-ai-manager" aria-label="Code AI">
            <div className="code-ai-hero">
              <div>
                <span className="code-ai-eyebrow">CODE AI</span>
                <h3>Coding models for Work</h3>
                <p>
                  Free, local GGUF models that can drive a coding agent — they call tools instead of describing them.
                  The list is ranked for <strong>{machine.label || "this machine"}</strong> by what actually fits:
                  weights plus a KV cache big enough for an agent&apos;s own prompt. Work runs offline on whichever
                  one you install, and Chat keeps its own model.
                </p>
              </div>
              <div className={`code-ai-status status-${pick ? "ready" : codeCatalogError ? "error" : "unknown"}`}>
                <strong>{codeCatalogBusy && !codeCatalog ? "Checking…" : pick ? `Recommended: ${pick.name}` : codeCatalogError ? "Catalog unavailable" : "Nothing fits"}</strong>
                <span>
                  {pick
                    ? `${pick.weightGb} GB weights · ${Number(pick.contextTokens).toLocaleString()}-token window · quality ${pick.quality}/100`
                    : codeCatalogError || "No model in the catalog fits this machine's usable memory. Free some memory or use a smaller quant."}
                </span>
              </div>
            </div>

            <div className="code-ai-actions">
              <button className="m3-btn m3-btn-tonal" onClick={() => loadCodeCatalog()} disabled={codeCatalogBusy}>
                <RefreshCw size={16} className={codeCatalogBusy ? "progress-spinner" : ""} />
                {codeCatalogBusy ? "Checking…" : "Refresh catalog"}
              </button>
              {codeCatalog?.verifiedAt && (
                <span className="code-ai-meta">Catalog {codeCatalog.catalogVersion} · verified {codeCatalog.verifiedAt} · llama.cpp {codeCatalog.backend?.pinnedRelease}</span>
              )}
            </div>

            {codeCatalogError && !codeCatalog && (
              <div className="code-ai-note">
                <ShieldAlert size={18} />
                <div><strong>Could not read the coding model catalog</strong><span>{codeCatalogError}</span></div>
              </div>
            )}

            <div className="code-model-grid">
              {models.map((model) => {
                const meta = verdictMeta(model.verdict);
                const downloadingJob = model.download ? getDownloadJob(model.download.filename, model.download.mirrorFilename) : null;
                const downloading = Boolean(downloadingJob?.active);
                const installed = Boolean(model.installed);
                const busy = codeWorkBusyId === model.id;
                return (
                  <article key={model.id} className="code-model-card">
                    <div className="code-model-card-head">
                      <div>
                        <h4>{model.name}</h4>
                        <span>{[model.params, model.license, model.riskLevel === "medium" ? "higher-risk quant" : "safe quant"].filter(Boolean).join(" · ")}</span>
                      </div>
                      <span className={`compatibility-pill ${meta.className}`} title={`Quality ${model.quality}/100 for agent work`}>{meta.label}</span>
                    </div>

                    <p>{model.bestFor}</p>

                    <div className="code-model-specs">
                      <span>{model.weightGb} GB weights</span>
                      <span>{Number(model.contextTokens) > 0 ? `${Number(model.contextTokens).toLocaleString()} ctx` : "no window"}</span>
                      <span>KV {model.kvGbPer4096} GB / 4K</span>
                      <span>Quality {model.quality}/100</span>
                      {model.toolCalling && <span>Tool calling</span>}
                      <span>{model.weightGb <= (machine.workingSetGb || 0) ? `${machine.workingSetGb} GB usable` : `${machine.systemRamGb} GB RAM`}</span>
                    </div>

                    {downloading && (
                      <div className="model-progress-section" style={{ marginTop: "2px" }}>
                        <div className="model-progress-label">
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                            <span className="loading-dot"></span>
                            Downloading
                          </span>
                          <span>{describeDownloadJob(downloadingJob).label}</span>
                        </div>
                        <div className="model-progress-bar">
                          <div className="model-progress-fill" style={{ width: `${Math.min(100, Math.max(0, Number(downloadingJob?.progress) || 0))}%`, transition: "width 0.2s ease" }}></div>
                        </div>
                        {describeDownloadJob(downloadingJob).detail && (
                          <div style={{ fontSize: "0.7rem", color: "var(--md-sys-color-outline)", marginTop: "4px" }}>
                            {describeDownloadJob(downloadingJob).detail}
                          </div>
                        )}
                      </div>
                    )}

                    {model.risk && <p className="code-model-risk">{model.risk}</p>}

                    <div className="code-model-actions">
                      <button
                        type="button"
                        className={installed ? "m3-btn m3-btn-tonal" : "m3-btn m3-btn-filled"}
                        onClick={() => handleCodeModelDownload(model)}
                        disabled={installed || downloading || !model.installable}
                        title={!model.installable ? `No verified file: search "${model.searchQuery}" instead` : undefined}
                      >
                        {installed ? <HardDrive size={14} /> : downloading ? <RefreshCw className="progress-spinner" size={14} /> : <DownloadCloud size={14} />}
                        <span>{installed ? "Downloaded" : downloading ? "Downloading" : model.installable ? `Download ${model.weightGb} GB` : "Search Hugging Face"}</span>
                      </button>
                      <button
                        type="button"
                        className="m3-btn m3-btn-text"
                        onClick={() => handleUseCodeModelForWork(model)}
                        disabled={!installed || busy}
                        title={installed ? "Make this the Work model and load it" : "Download it first"}
                      >
                        {busy ? <RefreshCw className="progress-spinner" size={14} /> : <Bot size={14} />}
                        <span>{busy ? "Loading…" : "Use for Work"}</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>

            <div className="code-ai-note">
              <Cpu size={18} />
              <div>
                <strong>Why these and not a leaderboard winner</strong>
                <span>
                  A coding agent needs a chat template that calls tools, a window of at least 16K for its own prompt and
                  tool schemas, and weights that fit beside the KV cache. On an 18 GB Mac only 14.3 GB is addressable, so
                  an 18 GB model is not a slower option — it does not load. Every entry here is free, offline, and checked
                  against the pinned llama.cpp build.
                </span>
              </div>
            </div>
          </section>
        );
      })()}

      {activeModelType === "text" && textLibraryMode === "video" && (
        <section className="video-ai-manager" aria-label="Video AI Manager">
          <div className="video-ai-hero">
            <div>
              <span className="video-ai-eyebrow">VIDEO AI MANAGER</span>
              <h3>Image-to-Video</h3>
              <p>Install, repair, and check everything required to animate images. LUKE AI STUDIO manages Python, Torch, Diffusers, FFmpeg, and the video pipeline for you.</p>
            </div>
            <div className={`video-ai-status status-${videoCapability.state || "unknown"}`}>
              <strong>{videoCapability.state === "ready" ? "Ready" : videoCapability.state === "installing" ? "Installing" : videoCapability.state === "error" ? "Needs repair" : "Not installed"}</strong>
              <span>{videoCapability.message || (videoCapability.installed ? "All required components are available." : "Required components have not been installed yet.")}</span>
            </div>
          </div>

          <div className="video-ai-actions">
            {videoCapability.state === "ready" ? (
              <button className="m3-btn m3-btn-tonal" onClick={() => handleVideoCapabilityAction(true)} disabled={videoActionBusy}>
                <RefreshCw size={16} className={videoActionBusy ? "progress-spinner" : ""} />
                Repair / Verify
              </button>
            ) : (
              <button className="m3-btn m3-btn-filled" onClick={() => handleVideoCapabilityAction(videoCapability.state === "error")} disabled={videoActionBusy || videoCapability.state === "installing"}>
                <DownloadCloud size={16} className={(videoActionBusy || videoCapability.state === "installing") ? "progress-spinner" : ""} />
                {videoCapability.state === "installing" ? "Installing…" : videoCapability.state === "error" ? "Repair Image-to-Video" : "Install Image-to-Video"}
              </button>
            )}
            <button className="m3-btn m3-btn-text" onClick={refreshVideoCapability}>Check again</button>
          </div>

          <div className="video-model-grid">
            {(videoCompatibility.models || []).map((model) => (
              <article key={model.id} className="video-model-card">
                <div className="video-model-card-head">
                  <div>
                    <h4>{model.name}</h4>
                    <span>{model.backends?.join(" • ") || "Video pipeline"}</span>
                  </div>
                  <span className={`compatibility-pill ${model.status || "blocked"}`}>{model.label || model.status}</span>
                </div>
                <p>{model.reason}</p>
                <div className="video-model-specs">
                  <span>Minimum RAM {model.minRamGb} GB</span>
                  <span>Minimum VRAM {model.minVramGb} GB</span>
                </div>
              </article>
            ))}
          </div>

          <div className="video-ai-note">
            <HardDrive size={18} />
            <div><strong>Storage aware</strong><span>Large video models can be stored on an external SSD or USB drive. Runtime files remain small and local for faster startup.</span></div>
          </div>
        </section>
      )}

      {activeModelType === "text" && textLibraryMode !== "video" && textLibraryMode !== "cloud" && textLibraryMode !== "open" && textLibraryMode !== "installed" && textLibraryMode !== "code" && (
        <div className="model-discovery-controls">
          <div className="model-search-box">
            <Search size={18} />
            <input
              type="search"
              value={modelSearch}
              onChange={(event) => setModelSearch(event.target.value)}
              placeholder="Search Hugging Face GGUF models..."
              aria-label="Search Hugging Face models"
            />
            {modelSearch && (
              <button type="button" onClick={() => setModelSearch("")} title="Clear search" aria-label="Clear model search">
                <X size={16} />
              </button>
            )}
          </div>
          <div className="model-filter-row" aria-label="Model filters">
            {MODEL_FILTERS.map((filter) => {
              const selected = selectedFilters.includes(filter.id);
              return (
                <button
                  key={filter.id}
                  type="button"
                  className={`model-filter-chip ${selected ? "selected" : ""}`}
                  onClick={() => toggleModelFilter(filter.id)}
                  aria-pressed={selected}
                >
                  {filter.label}
                  {selected && <X size={14} />}
                </button>
              );
            })}
            {selectedFilters.length > 0 && (
              <button type="button" className="model-filter-clear" onClick={() => setSelectedFilters([])}>
                Clear filters
              </button>
            )}
          </div>
          {isSearchingModels && (
            <div className="model-discovery-loading">
              <RefreshCw className="progress-spinner" size={16} />
              <span>Loading models from Hugging Face...</span>
            </div>
          )}
          {modelSearchError && (
            <div className="model-search-warning">
              {modelSearchError} Showing the built-in fallback catalog.
            </div>
          )}
          {/* The live library could not refresh. Not an error to fix — the bundled
              list is right there — so it is one quiet line, not a blocking alert. */}
          {libraryFeedNote && (
            <div className="model-search-warning">
              Live model list unavailable ({libraryFeedNote}) — showing the bundled catalog.
            </div>
          )}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
        {activeModelType === "text" && hasHuggingFaceResults && !isSearchingModels && displayedHuggingFaceModels.length === 0 && (
          <div className="m3-card model-search-empty">
            No downloadable single-file GGUF models matched this search and filter combination.
          </div>
        )}
        {visibleModelLibrary.filter((section) => section.items.length > 0).map((section) => (
          <div key={section.group} className="m3-card" style={{ margin: 0 }}>
            <h4 style={{ fontWeight: 700, marginBottom: "12px" }}>{section.group}</h4>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "12px" }}>
              {section.items.map((model) => {
                const hasMainModel = modelNames.includes(model.filename);
                const hasProjector = !model.projectorFilename || allModelNames.includes(model.projectorFilename);
                const needsProjector = Boolean(hasMainModel && model.projectorFilename && !hasProjector);
                const installed = hasMainModel && hasProjector;
                // Every file of a set counts as "this model downloading". Without
                // the companions, the card goes blank for the 2.85 GB spent on the
                // VAE and the text encoder — three quarters of the wait — and then
                // reappears at 0% for the last file.
                const downloadJob = getDownloadJob(
                  model.filename,
                  model.projectorFilename,
                  `${model.filename}.zip`,
                  ...(model.requiredFiles || []).map((file) => file.filename)
                );
                // `owned` is what stops the Q3 card claiming the Q4 download: both
                // quants fetch the same VAE and encoder, so the job matched both.
                const owned = !downloadOwner || downloadOwner === model.filename;
                const downloading = Boolean(downloadJob?.active) && owned;
                // A model that arrives as three files gets ONE bar for the set.
                // Without this the card says "6.7 GB total" while the bar tracks
                // the 335 MB VAE and restarts twice more — three separate "0 to
                // 100%" runs passing off as the progress of one download.
                const setProgress = owned && (model.requiredFiles || []).some((file) => file.expectedBytes)
                  ? describeSetDownload({
                      files: [...model.requiredFiles, { filename: model.filename, label: model.name, expectedBytes: model.modelBytes }],
                      jobs: Object.values(downloadJobs),
                      done: modelNames,
                    })
                  : null;
                const systemTier = getHardwareTier(specs);
                const isRecommended = typeof model.recommendedFit === "boolean"
                  ? model.recommendedFit
                  : model.recommendedTiers && model.recommendedTiers.includes(systemTier);
                const fitLabel = model.fitLabel || "Recommended Fit";
                return (
                  <div key={`${model.id || section.group}:${model.filename}`} style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "14px", background: "var(--md-sys-color-surface-variant)", border: "1px solid var(--md-sys-color-outline-variant)", borderRadius: "var(--md-shape-corner-medium)" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                      <span style={{ fontWeight: 700, display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        {model.name}
                        {isRecommended && (
                          <span title={model.fitReason || `Recommended for ${systemTier} tier hardware`} style={{
                            fontSize: "0.68rem", 
                            color: "#2e7d32", 
                            background: "#e8f5e9", 
                            padding: "2px 6px", 
                            borderRadius: "4px", 
                            fontWeight: "bold",
                            border: "1px solid #c8e6c9" 
                          }}>
                            [{fitLabel}]
                          </span>
                        )}
                      </span>
                      <span style={{ fontSize: "0.75rem", color: "var(--md-sys-color-outline)" }}>
                        {model.format} {model.resolution && model.resolution !== "N/A" && `• ${model.resolution}`}
                      </span>
                      {model.size && model.size !== "Unknown" ? (
                        <span style={{ fontSize: "0.75rem", color: "var(--md-sys-color-on-surface-variant)", fontWeight: 600 }}>
                          File size: {model.size}
                        </span>
                      ) : model.approxSize ? (
                        <span style={{ fontSize: "0.75rem", color: "var(--md-sys-color-on-surface-variant)", fontWeight: 600 }}>
                          File size: approx. {model.approxSize}
                        </span>
                      ) : null}
                    </div>
                    <p style={{ fontSize: "0.78rem", color: "var(--md-sys-color-on-surface-variant)", lineHeight: 1.35, margin: 0 }}>
                      {model.notes}
                    </p>
                    {downloading && (
                      <div className="model-progress-section" style={{ marginTop: "2px" }}>
                        <div className="model-progress-label">
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                            <span className="loading-dot"></span>
                            Downloading
                            {setProgress ? ` ${setProgress.step}/${setProgress.steps}` : ""}
                          </span>
                          <span>{setProgress ? setProgress.label : describeDownloadJob(downloadJob).label}</span>
                        </div>
                        <div className="model-progress-bar">
                          <div className="model-progress-fill" style={{ width: `${Math.min(100, Math.max(0, setProgress ? setProgress.percent : (Number(downloadJob?.progress) || 0)))}%`, transition: "width 0.2s ease" }}></div>
                        </div>
                        {(setProgress?.detail || describeDownloadJob(downloadJob).detail) && (
                          <div style={{ fontSize: "0.7rem", color: "var(--md-sys-color-outline)", marginTop: "4px" }}>
                            {setProgress?.detail || describeDownloadJob(downloadJob).detail}
                          </div>
                        )}
                        {setProgress?.stage && (
                          <div style={{ fontSize: "0.7rem", color: "var(--md-sys-color-outline)", marginTop: "2px" }}>
                            {setProgress.stage}
                          </div>
                        )}
                      </div>
                    )}
                    <button
                      className={installed ? "m3-btn m3-btn-tonal" : "m3-btn m3-btn-filled"}
                      style={{ height: "36px", marginTop: "auto" }}
                      onClick={() => {
                        if (model.actionType === "open-page") {
                          const targetUrl = safeExternalUrl(model.pageUrl);
                          if (targetUrl) window.open(targetUrl, "_blank", "noopener,noreferrer");
                          return;
                        }
                        if (model.actionType === "connect-cloud") {
                          showAlert({
                            title: "Connect Claude",
                            message: "Claude uses the Anthropic API and cannot be downloaded as a local model. Add your Anthropic API key in Cloud AI settings, then test the connection.",
                          });
                          return;
                        }
                        handleLibraryDownload(model);
                      }}
                      disabled={(installed || downloading) && !model.actionType}
                    >
                      {model.actionType === "connect-cloud" ? <Library size={14} /> : model.actionType === "open-page" ? <Library size={14} /> : installed ? <HardDrive size={14} /> : downloading ? <RefreshCw className="progress-spinner" size={14} /> : <DownloadCloud size={14} />}
                      <span>{model.actionType === "connect-cloud" ? "Connect" : model.actionType === "open-page" ? "View Official Model" : installed ? "Downloaded" : downloading ? "Downloading" : needsProjector ? "Download Vision File" : "Download"}</span>
                    </button>
                    <a
                      href={safeExternalUrl(model.pageUrl) || safeExternalUrl(model.url) || undefined}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        alignSelf: "center",
                        color: "var(--md-sys-color-primary)",
                        fontSize: "0.75rem",
                        fontWeight: 600,
                        lineHeight: 1.2,
                        textDecoration: "none",
                      }}
                    >
                      {model.actionType === "connect-cloud" ? "Anthropic model documentation" : model.pageUrl ? "View source" : "Save to Downloads folder"}
                    </a>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        {activeModelType === "text" && hasHuggingFaceResults && hasMoreModels && !isSearchingModels && (
          <button
            type="button"
            className="m3-btn m3-btn-tonal model-load-more"
            onClick={handleLoadMoreModels}
            disabled={isLoadingMoreModels}
          >
            {isLoadingMoreModels && <RefreshCw className="progress-spinner" size={16} />}
            <span>{isLoadingMoreModels ? "Loading more models..." : "Load More"}</span>
          </button>
        )}
      </div>

      {/* Local Drag and Drop Importer */}
      <div className="workspace-title-section" style={{ marginTop: "32px", marginBottom: "16px" }}>
        <h3 className="m3-card-title">
          <FolderOpen size={20} style={{ color: "var(--md-sys-color-primary)" }} />
          Local Model Import
        </h3>
      </div>
      {/* Importing Progress Bar */}
      {importProgress !== null && (
        <div className="m3-card" style={{ borderLeft: "4px solid var(--md-sys-color-primary)", marginTop: "24px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
            <h4 style={{ fontWeight: 600 }}>Copying Model to local folder: {importInfo.filename}</h4>
            <button className="m3-btn m3-btn-error" style={{ height: "34px", padding: "0 14px" }} onClick={handleCancelImport}>
              <Square size={14} />
              <span>Stop Import</span>
            </button>
          </div>
          <div className="model-progress-section" style={{ margin: "12px 0 6px 0" }}>
            <div className="model-progress-label">
              <span>{importInfo.status} ({importInfo.speed} MB/s)</span>
              <span>{importProgress}% ({importInfo.eta}s remaining)</span>
            </div>
            <div className="model-progress-bar">
              <div className="model-progress-fill" style={{ width: `${importProgress}%`, transition: "width 0.15s ease" }}></div>
            </div>
          </div>
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: "16px", marginTop: "16px" }}>
        <label className="import-box" style={{ margin: 0, height: "100%", justifyContent: "center" }}>
          <input
            type="file"
            style={{ display: "none" }}
            accept={activeModelType === "image" ? ".safetensors,.ckpt" : activeModelType === "text" ? ".gguf" : activeModelType === "speech" ? ".bin" : ".json"}
            onChange={handleImportFile}
            disabled={importProgress !== null}
          />
          <FolderOpen className="import-icon" />
          <span style={{ fontWeight: 600 }}>Choose weights file</span>
          <span style={{ fontSize: "0.75rem", color: "var(--md-sys-color-outline)", textAlign: "center" }}>
            Select {activeModelType === "image" ? "`.safetensors` or `.ckpt` weights." : activeModelType === "text" ? "`.gguf` weights." : activeModelType === "speech" ? "`whisper.cpp .bin` weights." : "`Kokoro .json` manifest."}
          </span>
        </label>

        <div className="m3-card" style={{ display: "flex", flexDirection: "column", justifyContent: "center", margin: 0, padding: "20px" }}>
          <h4 style={{ fontWeight: 600, marginBottom: "8px", display: "flex", alignItems: "center", gap: "8px" }}>
            <DownloadCloud size={16} />
            Download Model from URL
          </h4>
          <p style={{ fontSize: "0.75rem", color: "var(--md-sys-color-outline)", marginBottom: "12px" }}>
            Download any {activeModelType === "image" ? "Safetensors" : activeModelType === "text" ? "GGUF" : activeModelType === "speech" ? "Whisper .bin" : "Kokoro manifest"} model from Hugging Face directly to your models folder.
          </p>
          {activeDownloadJobs.length === 0 && partialDownloads.length > 0 && (
            <div className="model-search-warning" style={{ marginBottom: "12px" }}>
              {partialDownloads.length === 1 ? "A previous download left a partial file" : `A previous download left ${partialDownloads.length} partial files`}
              {" — "}
              {partialDownloads
                .slice(0, 3)
                .map((item) => `${item.filename} (${formatBytes(item.bytes)})`)
                .join(", ")}
              {partialDownloads.length > 3 ? ` and ${partialDownloads.length - 3} more` : ""}
              . Nothing is downloading now; starting that file again replaces it.
            </div>
          )}
          {activeDownloadJobs.length > 0 && (
            <div className="model-progress-section" style={{ marginTop: "0px", marginBottom: "12px" }}>
              <div className="model-progress-label">
                <span>{activeDownloadJobs.length} active download{activeDownloadJobs.length > 1 ? "s" : ""}</span>
                <span>Parallel Mode</span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "8px" }}>
                {activeDownloadJobs.map((job) => (
                  <div key={job.id || job.filename} style={{ padding: "8px", border: "1px solid var(--md-sys-color-outline-variant)", borderRadius: "var(--md-shape-corner-small)" }}>
                    <div className="model-progress-label">
                      <span style={{ fontSize: "0.75rem", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "220px" }} title={job.filename}>
                        {job.filename}
                      </span>
                      <span>{describeDownloadJob(job).label}</span>
                    </div>
                    <div className="model-progress-bar" style={{ margin: "4px 0" }}>
                      <div className="model-progress-fill" style={{ width: `${Math.min(100, Math.max(0, Number(job.progress) || 0))}%`, transition: "width 0.15s ease" }}></div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                      <span style={{ fontSize: "0.7rem", color: "var(--md-sys-color-outline)" }}>
                        {describeDownloadJob(job).detail || job.speed || "Downloading"}
                      </span>
                      <button type="button" className="m3-btn m3-btn-error" style={{ height: "28px", padding: "0 10px" }} onClick={() => handleCancelDownload(job.filename)}>
                        <Square size={12} />
                        <span>Stop</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <form onSubmit={handleUrlDownloadSubmit} style={{ display: "flex", gap: "8px" }}>
            <input
              type="text"
              className="m3-input"
              style={{ flex: 1, height: "40px" }}
              placeholder="e.g. https://huggingface.co/..."
              value={downloadUrl}
              onChange={(e) => setDownloadUrl(e.target.value)}
              disabled={false}
            />
            <button 
              type="submit" 
              className="m3-btn m3-btn-filled" 
              style={{ height: "40px" }}
              disabled={false}
            >
              Download
            </button>
          </form>
        </div>
      </div>

      {pendingLoadModel && (
        <div style={{ position: "fixed", inset: 0, zIndex: 50, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: "24px" }}>
          <div className="m3-card" style={{ maxWidth: "460px", width: "100%", margin: 0, border: "1px solid var(--md-sys-color-outline-variant)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "10px" }}>
              <AlertTriangle size={22} style={{ color: "var(--md-sys-color-error)" }} />
              <h3 style={{ fontSize: "1.05rem", fontWeight: 700 }}>Model Already Active</h3>
            </div>
            <p style={{ fontSize: "0.9rem", color: "var(--md-sys-color-on-surface-variant)", lineHeight: 1.45, marginBottom: "16px" }}>
              "{pendingLoadModel.activeRuntime?.model}" is already loaded as a {pendingLoadModel.activeRuntime?.label || "model"} model. Unload it before loading "{pendingLoadModel.modelId}" as a {getModelTypeLabel(pendingLoadModel.targetType)} model.
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
              <button className="m3-btn m3-btn-outlined" onClick={() => setPendingLoadModel(null)} disabled={isUnloading}>
                Cancel
              </button>
              <button className="m3-btn m3-btn-error" onClick={handleUnloadPendingOnly} disabled={isUnloading}>
                <Trash2 size={14} />
                <span>Unload</span>
              </button>
              <button className="m3-btn m3-btn-filled" onClick={handleUnloadThenLoad} disabled={isUnloading}>
                {isUnloading ? <RefreshCw className="progress-spinner" size={14} /> : <RefreshCw size={14} />}
                <span>Unload and Load</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {vramWarning && (
        <div style={{ position: "fixed", inset: 0, zIndex: 100, background: "rgba(0,0,0,0.65)", backdropFilter: "blur(4px)", display: "flex", alignItems: "center", justifyContent: "center", padding: "24px" }}>
          <div className="m3-card" style={{ maxWidth: "480px", width: "100%", margin: 0, padding: "24px", border: "1px solid var(--md-sys-color-error)", boxShadow: "0 8px 32px rgba(0, 0, 0, 0.45)", background: "var(--md-sys-color-surface)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "12px", marginBottom: "16px" }}>
              <AlertTriangle size={28} style={{ color: "var(--md-sys-color-error)" }} />
              <h3 style={{ fontSize: "1.2rem", fontWeight: 700, margin: 0, color: "var(--md-sys-color-on-surface)" }}>VRAM Limit Exceeded</h3>
            </div>
            <p style={{ fontSize: "0.92rem", color: "var(--md-sys-color-on-surface-variant)", lineHeight: 1.5, marginBottom: "20px", margin: 0 }}>
              The model <strong style={{ color: "var(--md-sys-color-on-surface)" }}>{vramWarning.modelId}</strong> is approximately <strong>{vramWarning.modelSizeGb.toFixed(1)} GB</strong>, which exceeds your currently available GPU VRAM of <strong>{vramWarning.freeVramGb.toFixed(1)} GB free</strong> (out of {vramWarning.totalVramGb.toFixed(1)} GB total).
              <br /><br />
              Loading this model on your GPU may fail, crash the backend, or cause extremely slow generation due to memory spilling.
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", flexWrap: "wrap" }}>
              <button 
                className="m3-btn m3-btn-outlined" 
                onClick={() => setVramWarning(null)}
              >
                Cancel
              </button>
              <button 
                className="m3-btn m3-btn-tonal"
                style={{ borderColor: "var(--md-sys-color-primary)", color: "var(--md-sys-color-primary)" }}
                onClick={async () => {
                  const targetModel = vramWarning.modelId;
                  setVramWarning(null);
                  if (setConstraints) {
                    setConstraints((prev) => ({
                      ...prev,
                      backendType: "cpu",
                      useGpu: false,
                    }));
                  }
                  const cpuConstraints = {
                    ...constraints,
                    backendType: "cpu",
                    useGpu: false,
                  };
                  await performLoadModel(targetModel, cpuConstraints);
                }}
              >
                Load on CPU
              </button>
              <button 
                className="m3-btn m3-btn-error" 
                onClick={async () => {
                  const targetModel = vramWarning.modelId;
                  setVramWarning(null);
                  await performLoadModel(targetModel);
                }}
              >
                Proceed anyway (GPU)
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default memo(ModelManager);
