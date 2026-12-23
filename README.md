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
