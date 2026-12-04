// Loom → Gemini review logic, shared by the Slack bot (api/slack.js) and the local CLI (scripts/review.js).
// Env vars are read when functions run (not at import), so the CLI can load .env first.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GoogleGenAI, createUserContent, createPartFromUri } from "@google/genai";

// ---------- Loom (unofficial endpoints) ----------
export function loomIdFromUrl(link) {
  return link.match(/loom\.com\/(?:share|embed)\/([a-f0-9]+)/i)?.[1] || null;
}

export async function getLoomVideoUrl(id) {
  for (const kind of ["transcoded-url", "raw-url"]) {
    try {
      const r = await fetch(`https://www.loom.com/api/campaigns/sessions/${id}/${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (r.ok) {
        const j = await r.json();
        if (j.url) return j.url;
      }
    } catch {}
  }
  return null;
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
export const PROMPT = `You are reviewing a Loom video where Bukunmi gives revision notes on an ad video to the AI clips team. Watch the video carefully (what is SAID and what is SHOWN on screen) and use the timestamped transcript for accuracy.

Output ONLY the revision requests, split into two sections, in this exact format (omit a section entirely if it has no requests):
[EDITING]
M:SS-M:SS (instruction)
[AI]
M:SS-M:SS (instruction)

Classification:
- EDITING: pauses, pacing, gaps, cuts, trimming/removing parts, reordering clips, voiceover timing/spacing/audio/voice issues, sound, on-screen text, colors/labels/graphics overlays.
- AI: anything about what is generated inside a clip: character/dog movement, mouth movement, expressions, glitches, anatomy (nails, paw, nerves), product (TSGP/grinder) placement or size, objects behaving wrong, new drawings/illustrations, zoom or camera motion inside a generated clip.
- Each request goes in exactly one section. Treat phrases like "with the AI team" as addressing, not part of the instruction.
- PRIORITY RULE: These ALWAYS go to EDITING, no matter what words are used (glitch, weird, different, deep, fix, etc.):
  • Voiceover: voice, tone, pitch, deep/different voice, VO glitches, VO timing/spacing, dialogue lines, who is talking
  • Sound: sound effects, SFX, music, audio levels, audio glitches
  • Editing: pauses, gaps, pacing, spacing, timing, cuts, trims, transitions, removing or reordering parts, shortening/lengthening clips
  Examples that are EDITING:
  (fix voice sounding different/deep)
  (fix too many pauses)
  (fix voiceover glitch)
  (add a sound effect when the grinder turns on)
  (smooth the transition between the bench and bedroom clips)
- Only put a request in AI if it is about something VISUAL generated inside the clip (characters, movement, expressions, objects, anatomy, product placement, drawings).
- Nail cutting, trimming or grinding visuals (how the nail looks, whether it gets shorter, where the tool touches) ALWAYS go to AI, even if the word 'cut' or 'trim' is used.

Rules:
- Timestamps are the LOOM VIDEO time range from when Bukunmi starts talking about that fix to when he finishes it. Use the timestamped transcript to get them exact. Ignore any timeline shown inside the ad player on screen.
- Instruction: short, direct, imperative, like a note to an editor. Examples: (make the grinding head a little bigger), (fix the TSGP position on the nail), (replace number 1 with 2, then put a drawing of a tesla on the road inside the box).
- Include specific details he says: colors, numbers, positions, what to replace, what to draw.
- Merge duplicate or overlapping requests about the same moment into one line.
- Order by timestamp within each section.
- No intro, no summary, no bullets, no numbering, no extra text beyond the section headers.
- If there are no requests, reply exactly: No revision requests found in this video.`;

// onProgress(stage) is optional: "uploading", "processing", "thinking".
export async function askGemini({ videoUrl, transcript, id, onProgress = () => {} }) {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const parts = [];
  let uploaded;

  if (videoUrl) {
    onProgress("uploading");
    const tmp = path.join(os.tmpdir(), `${id}.mp4`);
    const vr = await fetch(videoUrl);
    if (!vr.ok) throw new Error(`Video download failed (${vr.status})`);
    fs.writeFileSync(tmp, Buffer.from(await vr.arrayBuffer()));

    uploaded = await ai.files.upload({ file: tmp, config: { mimeType: "video/mp4" } });
    fs.unlinkSync(tmp);

    // Wait until Gemini finishes processing the video
    onProgress("processing");
    for (let i = 0; i < 60 && uploaded.state === "PROCESSING"; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      uploaded = await ai.files.get({ name: uploaded.name });
    }
    if (uploaded.state !== "ACTIVE") throw new Error(`Gemini video processing state: ${uploaded.state}`);
    parts.push(createPartFromUri(uploaded.uri, uploaded.mimeType));
  }

  parts.push(transcript ? `${PROMPT}\n\nTRANSCRIPT:\n${transcript}` : PROMPT);

  onProgress("thinking");
  const result = await ai.models.generateContent({
    model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    contents: createUserContent(parts),
    config: { thinkingConfig: { thinkingLevel: process.env.GEMINI_THINKING || "high" } },
  });

  if (uploaded) ai.files.delete({ name: uploaded.name }).catch(() => {});
  return (result.text || "No response from Gemini.").trim();
}
