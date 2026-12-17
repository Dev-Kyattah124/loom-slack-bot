// Gets a real video file for a Loom: Loom's MP4, its raw recording, or (when Loom only has a streaming
// playlist, which can last for hours after posting) an MP4 joined from the playlist's pieces.

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import ffmpegPath from "ffmpeg-static";

const run = promisify(execFile);
export const LOOM_TIMEOUT_MS = 20 * 1000; // for Loom's small API calls, so a stuck one can't use up the run's time
const mb = (n) => (n / 1024 / 1024).toFixed(1);

// Errors worth retrying the whole video step for (Loom may still be preparing the video).
export class VideoStepError extends Error {
  constructor(message, options) {
    super(message, options);
    this.retryVideoStep = true;
  }
}

// kind is "transcoded" or "raw". Returns a signed URL, or null if Loom has none (unofficial endpoint).
export async function getLoomUrl(id, kind) {
  try {
    const r = await fetch(`https://www.loom.com/api/campaigns/sessions/${id}/${kind}-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(LOOM_TIMEOUT_MS),
    });
    return r.ok ? (await r.json()).url || null : null;
  } catch {
    return null;
  }
}

// ---------- Download ----------
// Stream a URL straight to a file (no whole-video buffer in memory).
// Waits until the file is fully written and closed. expected = content-length or null.
async function downloadOnce(url, file) {
  let vr;
  try {
    vr = await fetch(url);
  } catch (err) {
    throw new VideoStepError(`Video download failed (${err.cause?.code || err.message})`, { cause: err });
  }
  if (!vr.ok || !vr.body) throw new VideoStepError(`Video download failed (${vr.status})`);
  // content-length counts compressed bytes when the response is compressed, so it can't be compared then
  const expected = vr.headers.get("content-encoding") ? null : Number(vr.headers.get("content-length")) || null;
  const out = fs.createWriteStream(file);
  try {
    const closed = once(out, "close");
    await pipeline(Readable.fromWeb(vr.body), out);
    if (!out.closed) await closed;
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw new VideoStepError(`Video download failed (${err.code || err.message})`, { cause: err });
  }
  return { bytes: fs.statSync(file).size, expected, contentType: vr.headers.get("content-type") || "" };
}

// Download, compare bytes on disk to content-length, and re-download once if they don't match.
async function downloadVideo(url, file) {
  for (let attempt = 1; ; attempt++) {
    const { bytes, expected, contentType } = await downloadOnce(url, file);
    console.log(`[video] downloaded ${bytes} bytes (${mb(bytes)} MB) · content-length: ${expected ?? "unknown"} · ${contentType || "no content-type"}${attempt > 1 ? " · re-download" : ""}`);
    if (!expected || bytes === expected) return { bytes, contentType };
    fs.rmSync(file, { force: true });
    if (attempt >= 2) throw new VideoStepError(`Video download incomplete (${bytes} of ${expected} bytes)`);
    console.warn(`[video] download size mismatch (${bytes} on disk vs ${expected} expected); downloading again`);
  }
}

// What a downloaded file really is, from its first bytes: "playlist", "video/mp4", "video/webm" or null.
function detectType(file, { url = "", contentType = "" } = {}) {
  const head = Buffer.alloc(16);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, head, 0, 16, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (["ftyp", "moov", "mdat", "free", "skip", "wide"].includes(head.toString("latin1", 4, 8))) return "video/mp4";
  if (head.readUInt32BE(0) === 0x1a45dfa3) return "video/webm";
  if (head.toString("utf8").replace(/^﻿/, "").startsWith("#EXTM3U")) return "playlist";
  if (/mpegurl/i.test(contentType) || /\.m3u8$/i.test(url.split(/[?#]/)[0])) return "playlist";
  return null;
}

// ---------- Playlist (HLS) ----------
const PIECES_AT_ONCE = 6;
const JOIN_TIMEOUT_MS = 2 * 60 * 1000;

// Links inside a playlist are relative and need the playlist's own signature (query string).
function resolveUri(uri, parent) {
  const u = new URL(uri, parent);
  if (!u.search) u.search = new URL(parent).search;
  return u.href;
}

const attr = (line, name) => line.match(new RegExp(`[:,]${name}=(?:"([^"]*)"|([^,]*))`))?.slice(1).find((v) => v !== undefined);

async function fetchPlaylist(url) {
  let r;
  try {
    r = await fetch(url);
  } catch (err) {
    throw new VideoStepError(`Playlist download failed (${err.cause?.code || err.message})`, { cause: err });
  }
  if (!r.ok) throw new VideoStepError(`Playlist download failed (${r.status})`);
  const text = (await r.text()).replace(/^﻿/, "");
  if (!text.startsWith("#EXTM3U")) throw new VideoStepError("Loom returned an unreadable playlist");
  return text.split(/\r?\n/).map((l) => l.trim());
}

// The video playlist (smallest one that is at least 720p, else the largest) and its separate audio, if any.
function pickStreams(lines, url) {
  const variants = [];
  lines.forEach((line, i) => {
    if (!line.startsWith("#EXT-X-STREAM-INF")) return;
    const uri = lines.slice(i + 1).find((l) => l && !l.startsWith("#"));
    if (uri) variants.push({ uri, height: Number(attr(line, "RESOLUTION")?.split("x")[1]) || 0, bandwidth: Number(attr(line, "BANDWIDTH")) || 0, audio: attr(line, "AUDIO") });
  });
  if (!variants.length) return { video: url, audio: null }; // already a single stream
  variants.sort((a, b) => a.height - b.height || a.bandwidth - b.bandwidth);
  const pick = variants.find((v) => v.height >= 720) || variants.at(-1);
  const tracks = lines.filter((l) => l.startsWith("#EXT-X-MEDIA:") && attr(l, "TYPE") === "AUDIO" && attr(l, "GROUP-ID") === pick.audio && attr(l, "URI"));
  const track = tracks.find((l) => attr(l, "DEFAULT") === "YES") || tracks[0];
  return { video: resolveUri(pick.uri, url), audio: track ? resolveUri(attr(track, "URI"), url) : null };
}

// Download every piece of one stream into dir and write a local playlist that points at them.
async function downloadStream(url, dir, name) {
  const lines = await fetchPlaylist(url);
  // Without the end marker the recording isn't complete yet
  if (!lines.includes("#EXT-X-ENDLIST")) throw new VideoStepError("Loom is still preparing the video");
  if (lines.some((l) => l.startsWith("#EXT-X-KEY") && attr(l, "METHOD") !== "NONE")) throw new VideoStepError("Loom playlist is encrypted");

  const files = new Map(); // piece URL -> local file name
  const localName = (uri) => {
    const href = resolveUri(uri, url);
    if (!files.has(href)) files.set(href, `${name}-${files.size}${path.extname(new URL(href).pathname) || ".ts"}`);
    return files.get(href);
  };
  const local = lines.map((l) => {
    if (l.startsWith("#EXT-X-MAP")) return l.replace(/URI="([^"]*)"/, (_, uri) => `URI="${localName(uri)}"`);
    return l && !l.startsWith("#") ? localName(l) : l;
  });
  if (!files.size) throw new VideoStepError("Loom playlist has no video pieces");

  const queue = [...files];
  const worker = async () => {
    for (let next; (next = queue.shift()); ) {
      const [href, file] = next;
      for (let attempt = 1; ; attempt++) {
        try {
          const { bytes, expected } = await downloadOnce(href, path.join(dir, file));
          if (!bytes || (expected && bytes !== expected)) throw new VideoStepError(`Video piece incomplete (${bytes} of ${expected ?? "?"} bytes)`);
          break;
        } catch (err) {
          if (attempt >= 3) {
            queue.length = 0; // stop the other workers too
            throw err;
          }
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
    }
  };
  // allSettled: every worker must be done before the caller deletes the folder
  const results = await Promise.allSettled(Array.from({ length: PIECES_AT_ONCE }, worker));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;

  const playlist = path.join(dir, `${name}.m3u8`);
  fs.writeFileSync(playlist, local.join("\n"));
  return { playlist, pieces: files.size };
}

// Download a playlist's pieces and join them into an MP4 at file (copied as they are, not re-encoded).
async function joinPlaylist(url, file) {
  const started = Date.now();
  const dir = fs.mkdtempSync(`${file}-pieces-`);
  try {
    const streams = pickStreams(await fetchPlaylist(url), url);
    const video = await downloadStream(streams.video, dir, "video");
    const audio = streams.audio ? await downloadStream(streams.audio, dir, "audio") : null;
    const args = ["-nostdin", "-v", "error", "-y", "-i", video.playlist];
    if (audio) args.push("-i", audio.playlist);
    args.push("-map", "0:v:0", "-map", audio ? "1:a:0" : "0:a:0?", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", file);
    try {
      await run(ffmpegPath, args, { timeout: JOIN_TIMEOUT_MS });
    } catch (err) {
      console.error(`[video] ffmpeg failed (${ffmpegPath}): ${err.code ?? err.signal ?? ""} ${String(err.stderr || err.message).slice(0, 1000)}`);
      throw new VideoStepError(`Could not join the Loom playlist (${err.code === "ENOENT" ? "ffmpeg missing" : "ffmpeg error"})`, { cause: err });
    }
    console.log(`[video] joined ${video.pieces} video + ${audio?.pieces ?? 0} audio pieces in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- Entry point ----------
// Save the Loom's video to file. Returns { source: "mp4" | "raw" | "joined-playlist", mimeType, bytes }.
// Throws (and leaves no file behind) if what Loom returned isn't a video, so nothing else gets uploaded.
export async function fetchLoomVideo({ videoUrl, id, file }) {
  const samePath = (a, b) => a.split("?")[0] === b.split("?")[0];
  try {
    let source = /transcoded/i.test(videoUrl.split("?")[0]) ? "mp4" : "raw";
    let got = await downloadVideo(videoUrl, file);
    let type = detectType(file, { url: videoUrl, contentType: got.contentType });

    if (type === "playlist") {
      console.log("[video] Loom returned a playlist, not a video file");
      const rawUrl = await getLoomUrl(id, "raw");
      if (rawUrl && !samePath(rawUrl, videoUrl)) {
        try {
          got = await downloadVideo(rawUrl, file);
          type = detectType(file, { url: rawUrl, contentType: got.contentType });
          source = "raw";
        } catch (err) {
          console.warn(`[video] raw recording not usable (${err.message}); joining the playlist`);
        }
      }
      if (!type?.startsWith("video/")) {
        await joinPlaylist(videoUrl, file);
        type = detectType(file);
        source = "joined-playlist";
      }
    }

    if (!type?.startsWith("video/")) throw new VideoStepError(`Loom didn't return a video file (${got.contentType || "unknown type"}, ${got.bytes} bytes)`);
    const bytes = fs.statSync(file).size;
    console.log(`[video] source: ${source} · ${type} · final size ${bytes} bytes (${mb(bytes)} MB)`);
    return { source, mimeType: type, bytes };
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
}
