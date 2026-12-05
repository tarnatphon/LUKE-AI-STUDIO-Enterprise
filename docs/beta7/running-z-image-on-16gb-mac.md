# Running Z-Image, Qwen-Image and Flux on an 18 GB M3 Pro

Until now the app could only load a single self-contained checkpoint. That is why
the Model Manager offered five SD 1.5 / SDXL models from 2023 and refused
everything newer: Z-Image, Qwen-Image and Flux are not one file, they are a
**set**, and the backend was started with `--model` only.

That is fixed. This page is what to download and what to expect.

## The rule in one line

A set is three files in `app/models/`:

| flag the app now passes | what it is | typical size |
|---|---|---|
| `--diffusion-model` | the big weights — **this is the file you pick** | 4–8 GB |
| `--vae` | the colour decoder: **`ae.safetensors`** (Flux's is `ae.sft`) | 335 MB |
| `--llm` | the text encoder, a `.gguf` | 2.5–4.8 GB |

Drop all three in `app/models/` and the largest one appears in AI Library as a
normal model. Pick it; the app finds the other two itself.

You do not pick the VAE or the text encoder. Picking `vae.safetensors` is refused,
with a message telling you to pick the diffusion model instead.

## Z-Image Turbo — start here

The best fit for this machine: 6B parameters, Apache 2.0, 8 steps at CFG 1.0,
and the engine's own docs say it runs on **4 GB** of VRAM.

**It is now in AI Library**, under *Z-Image — newest, fastest*. Pick it, confirm,
and it downloads the three files in the right order — the VAE and the text encoder
first, then the model — and skips any you already have. You do not need to fetch
anything by hand.

If you would rather do it manually, these are the three files, all verified against
the repositories:

| file | from | size |
|---|---|---|
| `z_image_turbo-Q4_K.gguf` | `leejet/Z-Image-Turbo-GGUF` | 3.86 GB |
| `Qwen3-4B-Instruct-2507-Q4_K_M.gguf` | `unsloth/Qwen3-4B-Instruct-2507-GGUF` | 2.50 GB |
| `ae.safetensors` | `Comfy-Org/Z-Image-Turbo`, path `split_files/vae/` | 335 MB |

Note the VAE is **`ae.safetensors`**, not `vae.safetensors` — an earlier draft of
this page said the wrong name. The whole set is 6.7 GB.

Why Q4_K and not Q8: the set must fit in memory together. Q4_K is 6.7 GB total;
Q8_0 is 10.5 GB and leaves almost nothing of the ~13–14 GB working budget for the
image itself. Start at Q4_K. The third option on the list, Q3_K, is 6.0 GB total
and is the quant the engine's maintainer documents for a 4 GB card.

Settings are already right — the app detects the family and sends **8 steps,
CFG 1.0, euler, `simple` scheduler, no negative prompt**. A negative prompt on a
distilled model makes the image worse, not better.

## Flux — if you want editing

Needs `ae.sft` (not `vae.safetensors`) and a T5 XXL text encoder:

```
flux1-dev-Q4_K_S.gguf        (≈6.8 GB)
t5xxl_fp16.gguf              (≈4.8 GB)
ae.sft                       (≈330 MB)
```

That set is ≈12 GB, which is tight on 16 GB. Flux is the faster option for editing
work but the tighter fit; Z-Image is the one that leaves room to breathe.

## Qwen-Image

Runs the same way. Check the licence before using it for anything commercial — the
2.1 weights are released for research use, not as an open licence like Z-Image's
Apache 2.0.

## What the app checks for you

- **A partial set is refused before launch**, naming the file that is missing:
  *"Put a VAE named vae.safetensors … in app/models/ next to it."* (The message
  offers the names the resolver accepts — `ae.safetensors`, `vae.safetensors` or
  `ae.sft`.) Previously this failed deep inside the engine, or silently produced a
  black image.
- **The memory budget counts all three files.** It used to measure only the
  diffusion model, under-reporting a Z-Image load by 2.8 GB — the difference
  between a load and an out-of-memory kill midway through the first image.
- **A component is never mistaken for a model.** `vae.safetensors` is 330 MB, over
  the "too small" floor, so it used to be accepted and launched with `--model`.
- **`--offload-to-cpu` is passed on macOS**, but only to a backend that reports it
  understands the flag.

## What is still not verified

The engine binaries are not in the CI sandbox, so **no set has actually been
spawned here**. The flags come from the pinned engine's own `docs/z_image.md`. The
first real launch happens on the Mac — if the backend exits on startup, check that
your build is the pinned one, because `--diffusion-model` and `--llm` are the newer
interface.

Expected on this machine: **40–50 seconds** per 1024×1024 image at 8 steps. That is
the number measured for Z-Image Turbo at 4-bit on an M-series laptop, not a promise
for yours.
