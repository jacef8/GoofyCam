# Goofy Cam

Silly face filters, face swaps, funny voices, and a Dance mode that turns a photo of a person into a dancing video.

## Run locally

```bash
npm start
```

The app listens on `PORT` (default `3000`). Node 18 or newer is required. There are no npm dependencies.

## Dance mode

Dance mode uses the live free Hugging Face Space [`alexnasa/Wan2.2-Animate-ZEROGPU`](https://huggingface.co/spaces/alexnasa/Wan2.2-Animate-ZEROGPU) by default. No credit card is required.

Optional Railway variables:

- `HF_TOKEN` — a free Hugging Face token. Raises the daily ZeroGPU quota and makes generations more reliable. Create one at https://huggingface.co/settings/tokens
- `FAL_KEY` — optional fal.ai key. Lets Dance mode use fal.ai Wan 2.2 Animate for faster, unqueued generations.

Tokens stay on the server and are never sent to the browser.

The free Space keeps audio from the dance clip when the clip has sound. Free jobs can take 1–2 minutes and may wait in a queue.

Preset dance clips in `samples/` are 7-second full-body dances:

- Hip-hop groove — Mixkit “Dynamic choreography by a girl on the street at night” (51304)
- Studio hip-hop — Mixkit “Woman dancing hip hop” (415)
- Studio groove — Pexels “Energetic Man Dancing” (7480858)
- Breakdance — Mixkit “Man breakdancing” (452)
- Street groove — Mixkit “Urban dancer dancing breakdance” (3628)

Those Mixkit clips use the Mixkit Stock Video Free License. The Pexels clip uses the Pexels free license. Other live ZeroGPU Wan Spaces, including `madhuriaa/wan22-animate-character-replace` and `hugging-apps/wan2-2-animate-2-14b`, share the same anonymous daily quota, so `HF_TOKEN` is the reliable free fallback when that quota is used up. `IA7Cast/Wan2.2-Animate` is live on CPU and depends on that Space operator's separate API quota, so it is not a stable free fallback. CPU-only copies of the 14B model cannot run it locally.
