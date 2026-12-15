// Loom → Gemini review logic, shared by the Slack bot (api/slack.js) and the local CLI (scripts/review.js).
// Env vars are read when functions run (not at import), so the CLI can load .env first.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
import { GoogleGenAI, ApiError, createUserContent, createPartFromUri } from "@google/genai";

// ---------- Loom (unofficial endpoints) ----------
export function loomIdFromUrl(link) {
  return link.match(/loom\.com\/(?:share|embed)\/([a-f0-9]+)/i)?.[1] || null;
}

// Returns { url, kind } where kind is "transcoded" or "raw", or null if neither works.
export async function getLoomVideoInfo(id) {
  for (const kind of ["transcoded", "raw"]) {
    try {
      const r = await fetch(`https://www.loom.com/api/campaigns/sessions/${id}/${kind}-url`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (r.ok) {
        const j = await r.json();
        if (j.url) return { url: j.url, kind };
      }
    } catch {}
  }
  return null;
}

export async function getLoomVideoUrl(id) {
  return (await getLoomVideoInfo(id))?.url || null;
}

export async function getLoomTranscript(id) {
  try {
    const r = await fetch("https://www.loom.com/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", "apollographql-client-name": "web" },
      body: JSON.stringify({
        operationName: "FetchVideoTranscript",
        variables: { videoId: id, password: null },
        query: `query FetchVideoTranscript($videoId: ID!, $password: String) {
          fetchVideoTranscript(videoId: $videoId, password: $password) {
            ... on VideoTranscriptDetails { captions_source_url source_url }
            ... on GenericError { message }
          }
        }`,
      }),
    });
    const j = await r.json();
    const d = j?.data?.fetchVideoTranscript;
    const src = d?.captions_source_url || d?.source_url;
    if (!src) return null;
    const t = await (await fetch(src)).text();
    return vttToTimestamped(t).slice(0, 100000);
  } catch {
    return null;
  }
}

// Turn VTT captions into lines like "[0:02] text" (cue start time as M:SS).
// Anything that isn't VTT cues falls back to plain text.
export function vttToTimestamped(t) {
  const lines = t.replace(/\r/g, "").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,]\d+\s*-->/);
    if (!m) continue;
    const secs = Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    const stamp = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
    const text = [];
    while (i + 1 < lines.length && lines[i + 1].trim()) text.push(lines[++i].trim());
    const joined = text.join(" ").replace(/<[^>]+>/g, "").trim();
    if (joined) out.push(`[${stamp}] ${joined}`);
  }
  return out.length ? out.join("\n") : t.trim();
}

// Split Gemini output into [EDITING] / [AI] lines. Returns null if no section headers were found
// or both sections are empty, so the caller can show the raw output instead.
export function parseSections(raw) {
  const out = { EDITING: [], AI: [] };
  let current = null;
  let sawHeader = false;
  for (const line of raw.replace(/```[a-z]*/gi, "").split("\n")) {
    const l = line.trim();
    if (!l) continue;
    const h = l.match(/^\**\[?\s*(EDITING|AI)\s*\]?\**:?$/i);
    if (h) {
      current = h[1].toUpperCase();
      sawHeader = true;
    } else if (current) {
      out[current].push(l);
    } else {
      return null; // text before any header: not the expected format
    }
  }
  return sawHeader && (out.EDITING.length || out.AI.length) ? out : null;
}

// ---------- Gemini ----------
export const PROMPT = `You are reviewing a Loom video where the reviewer gives revision notes on an ad video to the AI clips team. Watch the video carefully (what is SAID and what is SHOWN on screen) and use the timestamped transcript for accuracy.

Output ONLY the revision requests, split into two sections, in this exact format (omit a section entirely if it has no requests):
[EDITING]
M:SS-M:SS (instruction)
[AI]
M:SS-M:SS (instruction)

Classification:
- EDITING: pauses, pacing, gaps, cuts, trimming/removing parts, reordering clips, voiceover timing/spacing/audio/voice issues, sound, on-screen text, colors/labels/graphics overlays.
- AI: anything about what is generated inside a clip: character/dog movement, expressions, glitches, anatomy (nails, paw, nerves), product (TSGP/grinder) placement or size, objects behaving wrong, new drawings/illustrations, zoom or camera motion inside a generated clip.
- Each request goes in exactly one section. Treat phrases like "with the AI team" as addressing, not part of the instruction.
- PRIORITY RULE: These ALWAYS go to EDITING, no matter what words are used (glitch, weird, different, deep, fix, etc.):
  • Voiceover: voice, tone, pitch, deep/different voice, VO glitches, VO timing/spacing, dialogue lines, who is talking
  • Sound: sound effects, SFX, music, audio levels, audio glitches
  • Editing: pauses, gaps, pacing, spacing, timing, cuts, trims, transitions, removing or reordering parts, shortening/lengthening clips
  • Talking/lip-sync: mouth movement while talking, mouth moving too fast/too much/too little, lip sync, mouth not matching the voiceover, frozen mouth while speaking
  Examples that are EDITING:
  (fix voice sounding different/deep)
  (fix too many pauses)
  (fix voiceover glitch)
  (add a sound effect when the grinder turns on)
  (smooth the transition between the bench and bedroom clips)
  (slow down the dog's mouth movements while talking)
  (fix lip sync so the mouth matches the voiceover)
  (fix mouth moving too much)
- Only put a request in AI if it is about something VISUAL generated inside the clip (characters, movement, expressions, objects, anatomy, product placement, drawings).
- Nail cutting, trimming or grinding visuals (how the nail looks, whether it gets shorter, where the tool touches) ALWAYS go to AI, even if the word 'cut' or 'trim' is used.

Rules:
- Timestamps are the LOOM VIDEO time range from when the reviewer starts talking about that fix to when they finish it. Use the timestamped transcript to get them exact. Ignore any timeline shown inside the ad player on screen.
- Instruction: short, direct, imperative, like a note to an editor. Examples: (make the grinding head a little bigger), (fix the TSGP position on the nail), (replace number 1 with 2, then put a drawing of a tesla on the road inside the box).
- Include specific details they say: colors, numbers, positions, what to replace, what to draw.
- Merge duplicate or overlapping requests about the same moment into one line.
- Order by timestamp within each section.
- No intro, no summary, no bullets, no numbering, no extra text beyond the section headers.
- If there are no requests, reply exactly: No revision requests found in this video.`;

// ---------- Retry ----------
const RETRY_DELAYS_MS = [5000, 15000, 30000];
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isRetryable(err) {
  if (!err) return false;
  if (RETRY_STATUS.has(err.status) || RETRY_STATUS.has(err.code)) return true;
  const msg = String(err.message || "");
  if (msg.includes("Failed to convert server response to JSON")) return true;
  if (err.name === "TypeError" && /fetch failed|network/i.test(msg)) return true;
  const code = err.code || err.cause?.code;
  return NETWORK_CODES.has(code) || /^UND_ERR/.test(code || "");
}

// ---------- Google response capture (for production failure logs) ----------
// Each upload / file-status attempt runs inside its own store, so concurrent runs don't mix up responses.
const googleCalls = new AsyncLocalStorage();
let fetchWatched = false;

export const hideKey = (url) => String(url).replace(/([?&]key=)[^&\s]+/gi, "$1<hidden>");

function watchGoogleFetch() {
  if (fetchWatched) return;
  fetchWatched = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const store = googleCalls.getStore();
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || "";
    if (!store || !/googleapis\.com/.test(url)) return realFetch(input, init);
    const call = { method: init.method || input?.method || "GET", url: hideKey(url) };
    store.last = call;
    const res = await realFetch(input, init); // a network error leaves call without a status
    call.status = res.status;
    call.res = res.clone();
    return res;
  };
}

// Log which call failed, the attempt, the HTTP status and the first 1000 chars of Google's raw body.
async function logGoogleFailure(label, attempt, total, err, store) {
  const last = store?.last;
  let body = "(no Google response captured)";
  if (last?.res) {
    try {
      body = (await last.res.text()).slice(0, 1000) || "(empty)";
    } catch (e) {
      body = `(could not read body: ${e.message})`;
    }
  } else if (last) {
    body = "(no response: request failed before Google answered)";
  }
  console.error(
    [
      `[gemini] ${label} failed · attempt ${attempt}/${total} · HTTP ${last?.status ?? err?.status ?? "n/a"}`,
      last ? `  request: ${last.method} ${last.url}` : null,
      `  error: ${err?.name || "Error"}: ${hideKey(err?.message || err).slice(0, 300)}`,
      err?.cause ? `  cause: ${err.cause.code || ""} ${hideKey(err.cause.message || err.cause)}` : null,
      `  body (first 1000 chars): ${hideKey(body)}`,
    ]
      .filter(Boolean)
      .join("\n")
  );
}

// Run fn; on a retryable error wait 5s, 15s, 30s and try again (up to 3 retries).
// logFailures: log every failed attempt with Google's raw response (used for upload and file status).
export async function withRetry(label, fn, { logFailures = false } = {}) {
  if (logFailures) watchGoogleFetch();
  const total = RETRY_DELAYS_MS.length + 1;
  for (let attempt = 0; ; attempt++) {
    const store = {};
    try {
      return await (logFailures ? googleCalls.run(store, fn) : fn());
    } catch (err) {
      if (logFailures) await logGoogleFailure(label, attempt + 1, total, err, store);
      if (attempt >= RETRY_DELAYS_MS.length || !isRetryable(err)) throw err;
      const wait = RETRY_DELAYS_MS[attempt];
      console.warn(`[gemini] ${label} failed (${err.status || err.code || err.message}); retry ${attempt + 1}/${RETRY_DELAYS_MS.length} in ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}

// Short, human-readable error text. Gemini API errors become "Gemini <code>: <first sentence>".
export function shortError(err, max = 200) {
  let text;
  if (err instanceof ApiError) {
    let code = err.status;
    let msg = err.message || "";
    try {
      const body = JSON.parse(msg.slice(msg.indexOf("{")));
      const e = body.error || body;
      code = e.code || code;
      msg = e.message || msg;
    } catch {}
    text = `Gemini ${code}: ${(msg.match(/^[\s\S]*?[.!?](?=\s|$)/)?.[0] || msg).replace(/\s+/g, " ").trim()}`;
  } else {
    text = String(err?.message || err).replace(/\s+/g, " ").trim();
  }
  return text.length > max ? text.slice(0, max - 3) + "..." : text;
}

// Errors worth retrying the whole video step for (Loom may still be preparing the video).
class VideoStepError extends Error {
  constructor(message, options) {
    super(message, options);
    this.retryVideoStep = true;
  }
}

// Stream the Loom video straight to a file (no whole-video buffer in memory).
// Waits until the file is fully written and closed. Returns { bytes, expected } (expected = content-length or null).
async function downloadOnce(videoUrl, file) {
  let vr;
  try {
    vr = await fetch(videoUrl);
  } catch (err) {
    throw new VideoStepError(`Video download failed (${err.cause?.code || err.message})`, { cause: err });
  }
  if (!vr.ok || !vr.body) throw new VideoStepError(`Video download failed (${vr.status})`);
  const expected = Number(vr.headers.get("content-length")) || null;
  const out = fs.createWriteStream(file);
  try {
    const closed = once(out, "close");
    await pipeline(Readable.fromWeb(vr.body), out);
    if (!out.closed) await closed;
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw new VideoStepError(`Video download failed (${err.code || err.message})`, { cause: err });
  }
  return { bytes: fs.statSync(file).size, expected };
}

// Download, compare bytes on disk to content-length, and re-download once if they don't match.
async function downloadVideo(videoUrl, file) {
  for (let attempt = 1; ; attempt++) {
    const { bytes, expected } = await downloadOnce(videoUrl, file);
    const mb = (n) => (n / 1024 / 1024).toFixed(1);
    console.log(`[gemini] downloaded ${bytes} bytes (${mb(bytes)} MB) · content-length: ${expected ?? "unknown"}${attempt > 1 ? " · re-download" : ""}`);
    if (!expected || bytes === expected) return bytes;
    fs.rmSync(file, { force: true });
    if (attempt >= 2) throw new VideoStepError(`Video download incomplete (${bytes} of ${expected} bytes)`);
    console.warn(`[gemini] download size mismatch (${bytes} on disk vs ${expected} expected); downloading again`);
  }
}

// Download the Loom video, upload it to Gemini and wait until it's ready. Returns the file.
async function uploadVideo(ai, videoUrl, id, onProgress) {
  onProgress("uploading");
  const tmp = path.join(os.tmpdir(), `${id}-${process.pid}-${Date.now()}.mp4`);
  await downloadVideo(videoUrl, tmp);

  let file;
  try {
    file = await withRetry("file upload", () => ai.files.upload({ file: tmp, config: { mimeType: "video/mp4" } }), { logFailures: true });
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  // Wait until Gemini finishes processing the video
  onProgress("processing");
  try {
    for (let i = 0; i < 60 && file.state === "PROCESSING"; i++) {
      await sleep(3000);
      const name = file.name;
      file = await withRetry("file status check", () => ai.files.get({ name }), { logFailures: true });
    }
    if (file.state === "FAILED") throw new VideoStepError("Gemini video processing state: FAILED");
    if (file.state !== "ACTIVE") throw new Error(`Gemini video processing state: ${file.state}`);
  } catch (err) {
    ai.files.delete({ name: file.name }).catch(() => {});
    throw err;
  }
  return file;
}

const VIDEO_STEP_RETRY_MS = 20000;
const FRESH_MESSAGE_MS = 30000;
const FRESH_MESSAGE_WAIT_MS = 15000;
const TRANSCRIPT_RETRY_MS = [60000, 60000];

// Loom may not have the transcript ready right after posting: wait 60s and fetch it again, twice.
async function retryTranscript(id, onProgress) {
  for (const [i, wait] of TRANSCRIPT_RETRY_MS.entries()) {
    console.warn(`[loom] no transcript yet; waiting ${wait / 1000}s and fetching it again (${i + 1}/${TRANSCRIPT_RETRY_MS.length})`);
    onProgress("transcript-retry");
    await sleep(wait);
    const t = await getLoomTranscript(id);
    console.log(`[loom] transcript retry ${i + 1}: ${t ? `${t.length} chars` : "still not found"}`);
    if (t) return t;
  }
  return null;
}

// The video step with one full retry (after 20s) if the download fails or Gemini reports FAILED.
async function uploadVideoWithRetry(ai, videoUrl, id, onProgress) {
  try {
    return await uploadVideo(ai, videoUrl, id, onProgress);
  } catch (err) {
    if (!err.retryVideoStep) throw err;
    console.warn(`[gemini] video step failed (${shortError(err)}); retrying whole video step in ${VIDEO_STEP_RETRY_MS / 1000}s`);
    onProgress("video-retry");
    await sleep(VIDEO_STEP_RETRY_MS);
    return uploadVideo(ai, videoUrl, id, onProgress);
  }
}

// onProgress(stage) is optional: "waiting", "uploading", "processing", "video-retry", "transcript-retry", "video-failed", "thinking".
// postedAt (ms) is when the Loom was posted; if under 30s ago, the video step waits ~15s first.
// Returns { text, videoUsed, videoFailed, videoError, transcript, transcriptLate }. If the video can't be
// uploaded/processed it falls back to a transcript-only run (videoFailed = true, videoError = short reason).
// With no transcript, it re-fetches it twice (60s apart) first; transcriptLate = true if that worked.
// requireVideo: throw the video error instead of falling back to the transcript.
export async function askGemini({ videoUrl, transcript, id, postedAt, requireVideo = false, onProgress = () => {} }) {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const parts = [];
  let uploaded = null;
  let videoFailed = false;
  let videoError = null;
  let transcriptLate = false;

  if (videoUrl) {
    if (postedAt && Date.now() - postedAt < FRESH_MESSAGE_MS) {
      console.log(`[gemini] Loom posted under ${FRESH_MESSAGE_MS / 1000}s ago; waiting ${FRESH_MESSAGE_WAIT_MS / 1000}s before the video step`);
      onProgress("waiting");
      await sleep(FRESH_MESSAGE_WAIT_MS);
    }
    try {
      uploaded = await uploadVideoWithRetry(ai, videoUrl, id, onProgress);
      parts.push(createPartFromUri(uploaded.uri, uploaded.mimeType));
    } catch (err) {
      if (requireVideo) throw err;
      console.warn(`[gemini] video upload/processing failed, falling back to transcript only:`, err);
      if (!transcript) {
        transcript = await retryTranscript(id, onProgress);
        if (!transcript) throw new Error(`${shortError(err, 150)} (and no Loom transcript after ${TRANSCRIPT_RETRY_MS.length} retries)`, { cause: err });
        transcriptLate = true;
      }
      onProgress("video-failed");
      videoFailed = true;
      videoError = shortError(err, 80);
    }
  }

  parts.push(transcript ? `${PROMPT}\n\nTRANSCRIPT:\n${transcript}` : PROMPT);

  onProgress("thinking");
  try {
    const result = await withRetry("generateContent", () =>
      ai.models.generateContent({
        model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
        contents: createUserContent(parts),
        config: { thinkingConfig: { thinkingLevel: process.env.GEMINI_THINKING || "high" } },
      })
    );
    return { text: (result.text || "No response from Gemini.").trim(), videoUsed: Boolean(uploaded), videoFailed, videoError, transcript, transcriptLate };
  } finally {
    if (uploaded) ai.files.delete({ name: uploaded.name }).catch(() => {});
  }
}

// Footer status for video/transcript, e.g. "video ❌ (upload failed: Video download failed (403)) · transcript ✅".
// transcriptLate adds "(late)" when the transcript only arrived on a retry.
export function processedStatus({ videoUrl, transcript, videoFailed, videoError, transcriptLate = false, yes = "✅", no = "❌" }) {
  const failed = `${no} (upload failed${videoError ? `: ${videoError}` : ""})`;
  const video = videoUrl && !videoFailed ? yes : videoFailed ? failed : no;
  return `video ${video} · transcript ${transcript ? yes : no}${transcript && transcriptLate ? " (late)" : ""}`;
}
