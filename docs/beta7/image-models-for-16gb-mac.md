# Image model quality on a 16–18 GB Mac — what to run, and what this app must add

Written 2026-12-04 after the owner reported that generated images feel weak
compared with a hosted model. Research only; the code changes that came out of it
are the family detection and the loader guard (PR #178).

## The honest starting point

Local open-weight models on a 16–18 GB Mac **will not match** a hosted image model
such as ChatGPT's. A hosted model pairs a very large backbone with an invisible
prompt-rewriting layer and a safety/style stage; none of that exists locally. What
can change is that the gap becomes *small*, instead of the current gap, which is
mostly the app's own doing.

## Why the images are weak today

The app can only load **single-file checkpoints**, and its Model Manager library
offers exactly this:

| Model | Family | Released | What it is |
|---|---|---|---|
| Juggernaut XL v9 Lightning | SDXL-Lightning | SDXL era | fine-tune of an older architecture |
| DreamShaper XL Lightning | SDXL-Lightning | SDXL era | same |
| DreamShaper 8 | SD 1.5 | 2023 | 512 px, old |
| CyberRealistic V8 | SD 1.5 | 2023 | 512 px, old |
| ReV Animated v1.2.2 | SD 1.5 | 2023 | 512 px, old |

Every one is SD 1.5 or SDXL. On a 16–18 GB machine the ceiling that actually
matters is not the model, it is **SD 1.5's 512 px native resolution and 2023
training data**. No sampler or step-count change fixes that.

The pinned engine is **not** the limit. `stable-diffusion.cpp` at the tag this
repo pins (`master-721-8caa3f9`) carries `src/model/diffusion/z_image.hpp`,
`qwen_image.hpp`, `flux.hpp` and `krea2.hpp`, and ships `docs/z_image.md`. The
app is simply not using them.

## What to run, in order of value for this machine

### 1. Z-Image Turbo — the best fit (recommended)

- **6B parameters, Apache 2.0** — commercial use with no revenue cap.
- **8 steps at CFG 1.0.** Weights plus a Qwen3-4B text encoder and the FLUX VAE.
- Model card: "fits comfortably within 16 GB" consumer GPUs. Community GGUF quants
  reach ~6 GB, so an 18 GB unified-memory Mac has room to spare.
- Independent Mac test (M-series, 4-bit via mflux): **peak 5.5 GiB**, 41–49 s per
  1024² image — the lowest memory of the models tested, and the only one that fits
  a 16 GB machine comfortably.
- Strong on photorealism, environments, poses; renders **English and Chinese text**
  reliably, which no SD 1.5/SDXL checkpoint does.
- Weak point: slightly lower on Western portrait realism than the FLUX klein line.

Files the engine wants (from the backend's own `docs/z_image.md`):

```
--diffusion-model z_image_turbo-Q3_K.gguf        (or the bf16/fp8 safetensors)
--vae            ae.sft                          (the FLUX.1 VAE)
--llm            Qwen3-4B-Instruct-2507-Q4_K_M.gguf
--cfg-scale 1.0  --steps 8   -H 1024 -W 1024
```

Sources: `Comfy-Org/z_image_turbo` (safetensors), `leejet/Z-Image-Turbo-GGUF`
(GGUF), `unsloth/Qwen3-4B-Instruct-2507-GGUF` (encoder), `black-forest-labs/FLUX.1-schnell` (`ae.sft`).

**Do not raise CFG on this model.** Above 1.0 it re-enables the guidance pass,
doubling the work per step and degrading the image. Negative prompts do nothing at
CFG 1.0 — that is the trade distillation makes.

### 2. FLUX.2 [klein] 4B — fast, Apache 2.0, edits images

- 4B, Apache 2.0, step-distilled; ~13 GB shared memory, ~8.2–10.7 GiB measured.
- 15–16 s per image in the Mac test — the fastest of the current models.
- Lower raw quality (community board 839 vs Z-Image's ~937), but it **edits** from
  an instruction and takes multiple references in one architecture.
- Good second model for drafts and product shots.

### 3. Qwen-Image (2.1) — best text-in-image, limited licence

- Strongest bilingual text rendering and up to ten reference images for editing.
- Generation at 4–8 steps is usable on 16 GB; editing at 16 GB degrades to minutes.
- **2.1 is research-only**, so it is not a licence for paid client work.

### Tools, if you want a second harness

- **ComfyUI Desktop** — runs on Apple silicon via PyTorch Metal; needed if you want
  LoRAs or graph control. Note its docs say it does **not** use MLX, and a
  full-precision Z-Image run on an M-series Mac was reported at 19 minutes.
- **mflux** (MIT) — native MLX implementations with built-in quantisation; the
  fast path on Apple silicon. This is what produced the 40 s numbers above.

## What this app has to add before any of it works

The app starts the engine with `--model` alone (`startBackend`, `serve.cjs`). Every
architecture above needs a **multi-file** launch:

1. `startBackend` must accept a model *set* — diffusion weights + VAE + text
   encoder — and pass `--diffusion-model`, `--vae`, `--llm`.
2. Model Manager must be able to download and group three files per model, not one.
3. `image-quality.cjs` needs the family entries (done — `z-image-turbo`,
   `z-image`, `qwen-image`), plus a `--diffusion-fa` decision on Metal.
4. The Generator's status text should say which launch mode is in use.

Until that lands, the loader refuses those files with an explanation instead of
letting the engine fail obscurely — previously the guard only covered `.gguf`, so a
Z-Image `.safetensors` passed the check and died later.

## The cheapest quality win available today

Without any code change, on the models already shipped:

- **Juggernaut XL v9 Lightning at 1024², 6–8 steps, CFG 2** is the best this app
  can produce now. It is fine-tuned for photorealism and is the strongest thing in
  the library.
- **Prompt length.** SDXL/SD 1.5 prompts are truncated at 77 CLIP tokens (~59
  words). Anything past that is silently dropped — see `image-prompt-budget.cjs`.
- **Negative prompts** only do work above CFG 1.0, so they apply to SDXL here but
  never to the distilled Lightning profile at CFG 2. Keep them short.
