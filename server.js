// Goofy Cam server for Railway.
// Serves the PWA and a free-first Dance API. Tokens stay on the server.
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const HF_TOKEN = (process.env.HF_TOKEN || "").trim();
const FAL_KEY = (process.env.FAL_KEY || "").trim();

const HF_SPACE = "https://alexnasa-wan2-2-animate-zerogpu.hf.space";
const HF_SPACE_ID = "alexnasa/Wan2.2-Animate-ZEROGPU";
const HF_API = "animate_scene";
const FAL_MOVE = "fal-ai/wan/v2.2-14b/animate/move";
const FAL_REPLACE = "fal-ai/wan/v2.2-14b/animate/replace";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_IMAGE_BYTES + MAX_VIDEO_BYTES + 1024 * 1024;
const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_JOBS = 20;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
};

const SAMPLE_CLIPS = [
  { id: "hiphop", label: "Hip-hop groove", file: "hiphop.mp4" },
  { id: "street", label: "Studio hip-hop", file: "street.mp4" },
  { id: "groove", label: "Studio groove", file: "groove.mp4" },
  { id: "breakdance", label: "Breakdance", file: "breakdance.mp4" },
  { id: "outdoor", label: "Street groove", file: "outdoor.mp4" },
];

const jobs = new Map();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "goofy-dance-"));

function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function sendVideo(req, res, file, extraHeaders = {}) {
  fs.stat(file, (err, st) => {
    if (err) {
      if (!res.headersSent) json(res, 404, { error: "Could not load that video." });
      return;
    }
    const size = st.size;
    const range = req.headers.range;
    const headers = {
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Cache-Control": extraHeaders["Cache-Control"] || "public, max-age=3600",
      ...extraHeaders,
    };
    if (range) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      let start = match && match[1] ? Number(match[1]) : 0;
      let end = match && match[2] ? Number(match[2]) : size - 1;
      if (!match || Number.isNaN(start) || Number.isNaN(end) || start >= size || end >= size || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": end - start + 1,
      });
      if (req.method === "HEAD") return res.end();
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, "Content-Length": size });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

function hfHeaders(extra = {}) {
  const headers = { ...extra };
  if (HF_TOKEN) {
    headers["X-HF-Authorization"] = `Bearer ${HF_TOKEN}`;
    headers.Authorization = `Bearer ${HF_TOKEN}`;
  }
  return headers;
}

function falHeaders(extra = {}) {
  return { Authorization: `Key ${FAL_KEY}`, ...extra };
}

function activeBackend(requested) {
  if (requested === "fal" && FAL_KEY) return "fal";
  return "hf";
}

function publicInfo() {
  return {
    backend: FAL_KEY ? "fal-available" : "hf",
    defaultBackend: "hf",
    hfSpace: HF_SPACE_ID,
    hfLive: true,
    hfTokenConfigured: Boolean(HF_TOKEN),
    falConfigured: Boolean(FAL_KEY),
    free: true,
    audio: {
      hf: "kept",
      fal: "depends",
    },
    limits: {
      imageBytes: MAX_IMAGE_BYTES,
      videoBytes: MAX_VIDEO_BYTES,
      minSeconds: 2,
      maxSecondsHf: 8,
      maxSecondsFal: 12,
    },
    modes: [
      { id: "animate", label: "Animate photo", hf: "Pose Retarget", fal: "move" },
      { id: "replace", label: "Swap into dance", hf: "Character Swap", fal: "replace" },
    ],
    samples: SAMPLE_CLIPS.map(({ id, label }) => ({ id, label })),
    note: HF_TOKEN
      ? "Free Hugging Face ZeroGPU is the default. A Hugging Face token is set, so Dance uses that account's daily quota."
      : "Free Hugging Face ZeroGPU is the default and needs no credit card. Anonymous daily quota is small; add a free HF_TOKEN in Railway for more reliable generations.",
  };
}

function cleanupJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) {
      jobs.delete(id);
      if (job.dir) fs.rm(job.dir, { recursive: true, force: true }, () => {});
    }
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("Upload is too large."), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseMultipart(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!match) throw Object.assign(new Error("Expected a multipart upload."), { status: 400 });
  const boundary = Buffer.from(`--${(match[1] || match[2]).trim()}`);
  const parts = [];
  let start = buffer.indexOf(boundary);
  while (start !== -1) {
    const next = buffer.indexOf(boundary, start + boundary.length);
    if (next === -1) break;
    let part = buffer.subarray(start + boundary.length, next);
    if (part.subarray(0, 2).toString() === "\r\n") part = part.subarray(2);
    if (part.subarray(-2).toString() === "\r\n") part = part.subarray(0, -2);
    const split = part.indexOf("\r\n\r\n");
    if (split !== -1) {
      const headerText = part.subarray(0, split).toString("utf8");
      const body = part.subarray(split + 4);
      const name = /name="([^"]+)"/i.exec(headerText)?.[1];
      const filename = /filename="([^"]*)"/i.exec(headerText)?.[1];
      const type = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim();
      if (name) parts.push({ name, filename, type, data: body });
    }
    start = next;
  }
  return parts;
}

function fieldMap(parts) {
  const fields = {};
  const files = {};
  for (const part of parts) {
    if (part.filename) files[part.name] = part;
    else fields[part.name] = part.data.toString("utf8");
  }
  return { fields, files };
}

function looksLikeImage(file) {
  const type = (file.type || "").toLowerCase();
  const name = (file.filename || "").toLowerCase();
  return type.startsWith("image/") || /\.(jpe?g|png|webp|gif|bmp)$/.test(name);
}

function looksLikeVideo(file) {
  const type = (file.type || "").toLowerCase();
  const name = (file.filename || "").toLowerCase();
  return type.startsWith("video/") || /\.(mp4|webm|mov|m4v|avi)$/.test(name);
}

function extFor(file, fallback) {
  const name = file.filename || "";
  const ext = path.extname(name).toLowerCase();
  if (ext) return ext;
  const type = (file.type || "").toLowerCase();
  if (type.includes("png")) return ".png";
  if (type.includes("webp")) return ".webp";
  if (type.includes("jpeg") || type.includes("jpg")) return ".jpg";
  if (type.includes("webm")) return ".webm";
  if (type.includes("quicktime")) return ".mov";
  return fallback;
}

function friendlyHfError(raw) {
  const text = String(raw || "").trim();
  const lower = text.toLowerCase();
  if (!text || text === "null") {
    return HF_TOKEN
      ? "The free Hugging Face Space could not start this dance. It may be busy or out of daily ZeroGPU quota. Wait a bit and try again."
      : "The free Hugging Face Space could not start this dance. Anonymous ZeroGPU quota is used up for today. Add a free HF_TOKEN in Railway (create one at huggingface.co/settings/tokens, no credit card), then try again.";
  }
  if (lower.includes("quota") || lower.includes("exceeded") || lower.includes("zerogpu")) {
    return HF_TOKEN
      ? "Today's free Hugging Face ZeroGPU quota is used up. Try again after it resets, or add FAL_KEY in Railway for faster paid generations."
      : "The free Hugging Face ZeroGPU quota is used up. Other free Wan Spaces share that same anonymous daily limit, so switching Spaces will not help. Add a free HF_TOKEN in Railway (huggingface.co/settings/tokens, no credit card) for more daily generations, or try again tomorrow.";
  }
  if (lower.includes("queue") || lower.includes("busy") || lower.includes("gpu")) {
    return "The free Hugging Face Space is busy right now. Wait a minute and try again.";
  }
  return text.slice(0, 280);
}

async function hfUpload(filePath, filename) {
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append("files", new Blob([buf]), filename);
  const res = await fetch(`${HF_SPACE}/gradio_api/upload`, {
    method: "POST",
    headers: hfHeaders(),
    body: form,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Hugging Face upload failed (${res.status}). ${text.slice(0, 180)}`);
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error("Hugging Face upload returned an unexpected response."); }
  const uploaded = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!uploaded) throw new Error("Hugging Face upload did not return a file path.");
  return typeof uploaded === "string" ? uploaded : uploaded.path;
}

function gradioFile(filePath, origName) {
  return { path: filePath, orig_name: origName, meta: { _type: "gradio.FileData" } };
}

async function* readSse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = "message";
      const dataLines = [];
      for (const line of frame.split(/\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      yield { event, data: dataLines.join("\n") };
    }
  }
}

function parseMaybeJson(text) {
  if (!text || text === "null") return null;
  try { return JSON.parse(text); } catch { return text; }
}

function firstVideoFromGradio(payload) {
  const data = payload?.output?.data || payload?.data || payload;
  const list = Array.isArray(data) ? data : [data];
  for (const item of list) {
    if (!item) continue;
    if (typeof item === "string" && /\.(mp4|webm|mov)(\?|$)/i.test(item)) return { url: item };
    if (item.video) return item.video;
    if (item.path || item.url) return item;
  }
  return null;
}

async function downloadToFile(url, dest, headers = {}) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`Could not download the finished video (${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
  return dest;
}

async function downloadGradioVideo(fileData, dest) {
  const candidates = [];
  if (fileData.url) {
    candidates.push(fileData.url.startsWith("http") ? fileData.url : `${HF_SPACE}${fileData.url}`);
  }
  if (fileData.path) {
    if (/^https?:/i.test(fileData.path)) candidates.push(fileData.path);
    else candidates.push(`${HF_SPACE}/gradio_api/file=${fileData.path}`);
  }
  let lastErr;
  for (const url of candidates) {
    try { return await downloadToFile(url, dest, hfHeaders()); }
    catch (err) { lastErr = err; }
  }
  throw lastErr || new Error("The Space finished but did not return a video.");
}

async function runHfJob(job) {
  job.status = "running";
  job.message = "Uploading your photo and dance clip to the free Hugging Face Space…";
  const imagePath = await hfUpload(job.imagePath, path.basename(job.imagePath));
  const videoPath = await hfUpload(job.videoPath, path.basename(job.videoPath));
  job.message = "Waiting in the free Hugging Face queue…";

  const payload = {
    input_video: gradioFile(videoPath, path.basename(job.videoPath)),
    max_duration_s: job.seconds,
    edited_frame: gradioFile(imagePath, path.basename(job.imagePath)),
    rc_str: job.mode === "replace" ? "Character Swap" : "Pose Retarget",
    resolution_choice: "Low Res",
  };

  const submit = await fetch(`${HF_SPACE}/gradio_api/call/v2/${HF_API}`, {
    method: "POST",
    headers: hfHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  const submitText = await submit.text();
  if (!submit.ok) throw new Error(friendlyHfError(submitText || `Hugging Face call failed (${submit.status}).`));
  let eventId;
  try { eventId = JSON.parse(submitText).event_id; } catch { eventId = null; }
  if (!eventId) throw new Error("Hugging Face did not return a job id.");

  const stream = await fetch(`${HF_SPACE}/gradio_api/call/${HF_API}/${eventId}`, {
    headers: hfHeaders({ Accept: "text/event-stream" }),
  });
  if (!stream.ok) throw new Error(`Could not follow the Hugging Face job (${stream.status}).`);

  let sawTransient = false;
  for await (const frame of readSse(stream)) {
    if (frame.event === "heartbeat") continue;
    const data = parseMaybeJson(frame.data);
    if (frame.event === "estimation" || frame.event === "queue") {
      const rank = data?.rank;
      job.status = "queued";
      job.queueRank = typeof rank === "number" ? rank : job.queueRank;
      job.message = typeof rank === "number"
        ? `Waiting in the free queue (place ${rank + 1}). This can take 1–2 minutes.`
        : "Waiting in the free Hugging Face queue. This can take 1–2 minutes.";
    } else if (frame.event === "process_starts" || frame.event === "progress" || frame.event === "generating" || frame.event === "log") {
      job.status = "running";
      const desc = data?.progress_data?.[0]?.desc || data?.desc || data?.log || "";
      job.message = desc
        ? `Making your dance video… ${String(desc).slice(0, 120)}`
        : "Making your dance video on free ZeroGPU. This usually takes 1–2 minutes.";
    } else if (frame.event === "process_completed" || frame.event === "complete") {
      if (data && data.success === false) throw new Error(friendlyHfError(data?.error || data?.message));
      const video = firstVideoFromGradio(data);
      if (!video) throw new Error("The Space finished without a video. Try a clearer photo and a dance clip with one person.");
      job.message = "Downloading your dance video…";
      await downloadGradioVideo(video, job.resultPath);
      return;
    } else if (frame.event === "error") {
      const errText = data && typeof data === "object"
        ? (data.error || data.message || data.title || "")
        : (typeof data === "string" ? data : "");
      if ((!errText || errText === "null") && !sawTransient) {
        sawTransient = true;
        job.message = "The free Space hiccuped. Waiting to see if the job continues…";
        continue;
      }
      throw new Error(friendlyHfError(errText));
    }
  }
  if (fs.existsSync(job.resultPath) && fs.statSync(job.resultPath).size > 0) return;
  throw new Error(friendlyHfError(""));
}

async function falUpload(filePath, filename, contentType) {
  const init = await fetch("https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", {
    method: "POST",
    headers: falHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ file_name: filename, content_type: contentType }),
  });
  const info = await init.json().catch(() => ({}));
  if (!init.ok || !info.upload_url || !info.file_url) {
    throw new Error("fal.ai upload could not start. Check that FAL_KEY is valid.");
  }
  const put = await fetch(info.upload_url, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body: fs.readFileSync(filePath),
  });
  if (!put.ok) throw new Error("fal.ai upload failed.");
  return info.file_url;
}

async function runFalJob(job) {
  job.status = "running";
  job.message = "Uploading your photo and dance clip to fal.ai…";
  const imageUrl = await falUpload(job.imagePath, path.basename(job.imagePath), job.imageType || "image/jpeg");
  const videoUrl = await falUpload(job.videoPath, path.basename(job.videoPath), job.videoType || "video/mp4");
  const model = job.mode === "replace" ? FAL_REPLACE : FAL_MOVE;
  job.message = "fal.ai is making your dance video…";
  const submit = await fetch(`https://queue.fal.run/${model}`, {
    method: "POST",
    headers: falHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      image_url: imageUrl,
      video_url: videoUrl,
      resolution: "480p",
      video_quality: "high",
    }),
  });
  const queued = await submit.json().catch(() => ({}));
  if (!submit.ok || !queued.request_id) {
    throw new Error(queued.detail || queued.error || "fal.ai rejected the dance job. Check FAL_KEY and try again.");
  }
  const requestId = queued.request_id;
  const started = Date.now();
  while (Date.now() - started < 8 * 60 * 1000) {
    const statusRes = await fetch(`https://queue.fal.run/${model}/requests/${requestId}/status`, {
      headers: falHeaders(),
    });
    const status = await statusRes.json().catch(() => ({}));
    if (status.status === "IN_QUEUE") {
      job.status = "queued";
      job.message = `fal.ai queue${status.queue_position != null ? ` (place ${status.queue_position})` : ""}.`;
    } else if (status.status === "IN_PROGRESS") {
      job.status = "running";
      job.message = "fal.ai is generating your dance video…";
    } else if (status.status === "COMPLETED") {
      const resultRes = await fetch(`https://queue.fal.run/${model}/requests/${requestId}`, { headers: falHeaders() });
      const result = await resultRes.json().catch(() => ({}));
      const url = result?.video?.url || result?.data?.video?.url;
      if (!url) throw new Error("fal.ai finished without a video.");
      await downloadToFile(url, job.resultPath);
      return;
    } else if (status.status === "FAILED" || status.error) {
      throw new Error(status.error || "fal.ai could not make that dance video.");
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  throw new Error("fal.ai took too long. Try a shorter dance clip.");
}

async function processJob(job) {
  try {
    if (job.backend === "fal") await runFalJob(job);
    else await runHfJob(job);
    job.status = "done";
    job.message = job.backend === "hf"
      ? "Dance video ready. The free Space keeps sound from your dance clip when the clip has audio."
      : "Dance video ready.";
    job.finishedAt = Date.now();
  } catch (err) {
    job.status = "error";
    job.message = err.message || "Dance generation failed.";
    job.finishedAt = Date.now();
  }
}

function jobPublic(job) {
  return {
    id: job.id,
    status: job.status,
    message: job.message,
    backend: job.backend,
    backendLabel: job.backend === "fal" ? "fal.ai" : "Free Hugging Face ZeroGPU",
    queueRank: job.queueRank ?? null,
    mode: job.mode,
    seconds: job.seconds,
    resultUrl: job.status === "done" ? `/api/dance/jobs/${job.id}/result` : null,
    audioNote: job.backend === "hf"
      ? "The free Wan Space copies audio from your dance clip when the clip has sound."
      : "fal.ai Wan Animate usually returns silent video. Play your dance clip beside it if you want the song.",
  };
}

async function handleApi(req, res, url) {
  cleanupJobs();
  if (req.method === "GET" && url.pathname === "/api/dance/info") {
    try {
      const schema = await fetch(`${HF_SPACE}/gradio_api/info`, { headers: hfHeaders() });
      const info = publicInfo();
      info.hfLive = schema.ok;
      if (schema.ok) {
        const body = await schema.json();
        info.hfEndpoint = Object.keys(body.named_endpoints || {})[0] || null;
      }
      return json(res, 200, info);
    } catch {
      const info = publicInfo();
      info.hfLive = false;
      return json(res, 200, info);
    }
  }

  if (req.method === "GET" && url.pathname === "/api/dance/samples") {
    return json(res, 200, { samples: SAMPLE_CLIPS.map(({ id, label }) => ({ id, label, url: `/api/dance/samples/${id}` })) });
  }

  const sampleMatch = url.pathname.match(/^\/api\/dance\/samples\/([a-z0-9-]+)$/);
  if ((req.method === "GET" || req.method === "HEAD") && sampleMatch) {
    const sample = SAMPLE_CLIPS.find(s => s.id === sampleMatch[1]);
    if (!sample) return json(res, 404, { error: "Unknown sample clip." });
    sendVideo(req, res, path.join(__dirname, "samples", sample.file));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/dance/jobs") {
    if (jobs.size >= MAX_JOBS) return json(res, 429, { error: "Too many dance jobs right now. Wait for one to finish." });
    let body;
    try { body = await readBody(req, MAX_BODY_BYTES); }
    catch (err) { return json(res, err.status || 400, { error: err.message }); }

    let parts;
    try { parts = parseMultipart(body, req.headers["content-type"]); }
    catch (err) { return json(res, err.status || 400, { error: err.message }); }
    const { fields, files } = fieldMap(parts);
    const image = files.image;
    const video = files.video;
    if (!image) return json(res, 400, { error: "Add a photo of the person who should dance." });
    if (!video) return json(res, 400, { error: "Add a dance video to copy the moves from." });
    if (!looksLikeImage(image)) return json(res, 400, { error: "The photo needs to be an image file." });
    if (!looksLikeVideo(video)) return json(res, 400, { error: "The dance clip needs to be a video file." });
    if (image.data.length > MAX_IMAGE_BYTES) return json(res, 413, { error: "That photo is too big. Use a picture under 8 MB." });
    if (video.data.length > MAX_VIDEO_BYTES) return json(res, 413, { error: "That dance clip is too big. Use a video under 40 MB." });
    if (image.data.length < 32 || video.data.length < 32) return json(res, 400, { error: "Those files look empty. Pick the photo and dance clip again." });

    const backend = activeBackend(fields.backend);
    if (fields.backend === "fal" && !FAL_KEY) {
      return json(res, 400, { error: "fal.ai is not configured. Dance mode is using the free Hugging Face Space." });
    }
    const mode = fields.mode === "replace" ? "replace" : "animate";
    const maxSeconds = backend === "fal" ? 12 : 8;
    let seconds = Number(fields.seconds || 4);
    if (!Number.isFinite(seconds)) seconds = 4;
    seconds = Math.max(2, Math.min(maxSeconds, Math.round(seconds)));

    const id = crypto.randomUUID();
    const dir = path.join(tmpRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    const imagePath = path.join(dir, `photo${extFor(image, ".jpg")}`);
    const videoPath = path.join(dir, `dance${extFor(video, ".mp4")}`);
    fs.writeFileSync(imagePath, image.data);
    fs.writeFileSync(videoPath, video.data);

    const job = {
      id,
      dir,
      createdAt: Date.now(),
      status: "queued",
      message: backend === "fal"
        ? "Starting fal.ai…"
        : "Starting the free Hugging Face Space. This can take 1–2 minutes.",
      backend,
      mode,
      seconds,
      imagePath,
      videoPath,
      imageType: image.type || "image/jpeg",
      videoType: video.type || "video/mp4",
      resultPath: path.join(dir, "result.mp4"),
      queueRank: null,
    };
    jobs.set(id, job);
    processJob(job);
    return json(res, 202, jobPublic(job));
  }

  const jobMatch = url.pathname.match(/^\/api\/dance\/jobs\/([0-9a-f-]{36})(?:\/(result))?$/i);
  if (jobMatch) {
    const job = jobs.get(jobMatch[1]);
    if (!job) return json(res, 404, { error: "That dance job expired or was not found." });
    if ((req.method === "GET" || req.method === "HEAD") && jobMatch[2] === "result") {
      if (job.status !== "done" || !fs.existsSync(job.resultPath)) {
        return json(res, 409, { error: "That dance video is not ready yet." });
      }
      sendVideo(req, res, job.resultPath, {
        "Cache-Control": "no-store",
        "Content-Disposition": 'inline; filename="goofy-dance.mp4"',
      });
      return;
    }
    if (req.method === "GET") return json(res, 200, jobPublic(job));
  }

  return json(res, 404, { error: "Not found" });
}

function serveStatic(req, res) {
  let p = decodeURIComponent(req.url.split("?")[0]);
  if (p === "/") p = "/index.html";
  const file = path.join(__dirname, path.normalize(p).replace(/^(\.\.[\/\\])+/, ""));
  if (!file.startsWith(__dirname) || p.includes("server.js") || p.includes("package.json")) {
    res.writeHead(404); return res.end();
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
      "Cache-Control": p.endsWith(".html") || p.endsWith("sw.js") ? "no-cache" : "public, max-age=3600",
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/api/")) {
    handleApi(req, res, url).catch(err => {
      if (!res.headersSent) json(res, 500, { error: err.message || "Server error" });
    });
    return;
  }
  serveStatic(req, res);
});

server.listen(PORT, () => console.log("Goofy Cam running"));
