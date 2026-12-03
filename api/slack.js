// Slack → Loom → Gemini → Slack automation
// Watches SOURCE channel for Loom links from Bukunmi, extracts his requests, posts to RESULT channel.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { waitUntil } from "@vercel/functions";
import { GoogleGenAI, ApiError, createUserContent, createPartFromUri } from "@google/genai";

export const config = { api: { bodyParser: false } };

const {
  SLACK_BOT_TOKEN,
  SLACK_SIGNING_SECRET,
  SOURCE_CHANNEL_ID,
  RESULT_CHANNEL_ID,
  BUKUNMI_USER_ID,
  GEMINI_API_KEY,
  GEMINI_MODEL = "gemini-2.5-flash",
  AI_CLIPS_GROUP_ID,
} = process.env;

// ---------- HTTP entry ----------
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(200).send("Loom bot is running");

  const raw = await readRaw(req);
  if (!verifySlack(req, raw)) return res.status(401).send("bad signature");

  const body = JSON.parse(raw);

  // Slack URL verification (first-time setup)
  if (body.type === "url_verification") return res.status(200).json({ challenge: body.challenge });

  // Slack retries if we're slow — ignore retries to avoid duplicate posts
  if (req.headers["x-slack-retry-num"]) return res.status(200).send("ok");

  const ev = body.event || {};
  const isTarget =
    ev.type === "message" &&
    !ev.subtype &&
    ev.channel === SOURCE_CHANNEL_ID &&
    ev.user === BUKUNMI_USER_ID;

  const links = isTarget ? extractLoomLinks(ev.text || "") : [];

  // Ack Slack immediately (<3s), keep working in background
  res.status(200).send("ok");

  if (links.length) {
    waitUntil(
      (async () => {
        for (const link of links) {
          try {
            await processLoom(link, ev);
          } catch (err) {
            console.error(`[loom] Failed to process ${link}:`, err);
            await postSlack(RESULT_CHANNEL_ID, `⚠️ Couldn't process Loom: ${link}\nError: ${shortError(err)}`);
          }
        }
      })()
    );
  }
}

// Short, Slack-friendly error text. Gemini API errors become "Gemini <code>: <first sentence>".
function shortError(err) {
  if (!(err instanceof ApiError)) return String(err?.message || err);
  let code = err.status;
  let msg = err.message || "";
  try {
    const body = JSON.parse(msg.slice(msg.indexOf("{")));
    const e = body.error || body;
    code = e.code || code;
    msg = e.message || msg;
  } catch {}
  let first = (msg.match(/^[\s\S]*?[.!?](?=\s|$)/)?.[0] || msg).replace(/\s+/g, " ").trim();
  if (first.length > 200) first = first.slice(0, 197) + "...";
  return `Gemini ${code}: ${first}`;
}

// ---------- Main pipeline ----------
async function processLoom(link, ev) {
  const started = Date.now();
  try {
    await runLoom(link, ev);
  } finally {
    console.log(`[loom] processLoom took ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
}

async function runLoom(link, ev) {
  const id = link.match(/loom\.com\/(?:share|embed)\/([a-f0-9]+)/i)[1];

  const [videoUrl, transcript] = await Promise.all([getLoomVideoUrl(id), getLoomTranscript(id)]);
  console.log(`[loom] ${id} videoUrl: ${Boolean(videoUrl)}, transcript length: ${transcript ? transcript.length : 0}`);
  if (!videoUrl && !transcript) throw new Error("Could not get video or transcript from Loom (is the video public?)");

  const requests = await askGemini({ videoUrl, transcript, id });

  const [permalink, thread] = await Promise.all([getPermalink(ev.channel, ev.ts), getThreadInfo(ev)]);
  const task = parseTaskDetails(thread.parentText);
  const when = new Date(Number(ev.ts) * 1000).toLocaleString("en-US", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
    timeStyle: "short",
  });

  const greeting = AI_CLIPS_GROUP_ID
    ? `Hey <!subteam^${AI_CLIPS_GROUP_ID}> Can you please help me revise these clips`
    : "Hey team Can you please help me revise these clips";

  const sections = parseSections(requests);
  const blocks = [];
  if (!sections) {
    blocks.push(`*Requests*\n${requests}`);
  } else {
    if (sections.EDITING.length) {
      const { editorId } = thread;
      const header = editorId ? `*🎬 For the Editor* <@${editorId}>` : "*🎬 For the Editor*";
      blocks.push(`${header}\n${sections.EDITING.join("\n")}`);
    }
    if (sections.AI.length) {
      const supply = thread.editorId
        ? `:warning: <@${thread.editorId}> Supply the needed Clips and avatar for clips revision ASAP`
        : ":warning: Editor, supply the needed Clips and avatar for clips revision ASAP";
      blocks.push(`*🤖 AI Clips Team*\n${greeting}\n${sections.AI.join("\n")}\n\n${supply}`);
    }
  }

  const headerLines = [`*New requests from Bukunmi* (${when})`];
  if (task.title) headerLines.push(task.title);
  if (task.taskLink) headerLines.push(`Completed Task Link: <${task.taskLink}|Task Link>`);
  if (task.notionLink) headerLines.push(`Notion Link: <${task.notionLink}|${linkLabel(task.title) || "Notion"}>`);
  headerLines.push(`Loom: ${link}${permalink ? ` · <${permalink}|Original message>` : ""}`);

  const text =
    headerLines.join("\n") +
    "\n\n" +
    blocks.join("\n\n") +
    `\n\nProcessed: video ${videoUrl ? ":white_check_mark:" : ":x:"} · transcript ${transcript ? ":white_check_mark:" : ":x:"}`;

  await postSlack(RESULT_CHANNEL_ID, text);
}

// ---------- Loom (unofficial endpoints) ----------
async function getLoomVideoUrl(id) {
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

async function getLoomTranscript(id) {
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
function vttToTimestamped(t) {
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
// or both sections are empty, so the caller can post the raw output instead.
function parseSections(raw) {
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
const PROMPT = `You are reviewing a Loom video where Bukunmi gives revision notes on an ad video to the AI clips team. Watch the video carefully (what is SAID and what is SHOWN on screen) and use the timestamped transcript for accuracy.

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

async function askGemini({ videoUrl, transcript, id }) {
  const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
  const parts = [];
  let uploaded;

  if (videoUrl) {
    const tmp = path.join("/tmp", `${id}.mp4`);
    const vr = await fetch(videoUrl);
    if (!vr.ok) throw new Error(`Video download failed (${vr.status})`);
    fs.writeFileSync(tmp, Buffer.from(await vr.arrayBuffer()));

    uploaded = await ai.files.upload({ file: tmp, config: { mimeType: "video/mp4" } });
    fs.unlinkSync(tmp);

    // Wait until Gemini finishes processing the video
    for (let i = 0; i < 60 && uploaded.state === "PROCESSING"; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      uploaded = await ai.files.get({ name: uploaded.name });
    }
    if (uploaded.state !== "ACTIVE") throw new Error(`Gemini video processing state: ${uploaded.state}`);
    parts.push(createPartFromUri(uploaded.uri, uploaded.mimeType));
  }

  parts.push(transcript ? `${PROMPT}\n\nTRANSCRIPT:\n${transcript}` : PROMPT);

  const result = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: createUserContent(parts),
    config: { thinkingConfig: { thinkingLevel: process.env.GEMINI_THINKING || "high" } },
  });

  if (uploaded) ai.files.delete({ name: uploaded.name }).catch(() => {});
  return (result.text || "No response from Gemini.").trim();
}

// ---------- Slack helpers ----------
async function slackApi(method, payload) {
  const r = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${SLACK_BOT_TOKEN}` },
    body: JSON.stringify(payload),
  });
  const j = await r.json();
  if (!j.ok) console.error(`Slack ${method} error:`, j.error);
  return j;
}

const postSlack = (channel, text) => slackApi("chat.postMessage", { channel, text, unfurl_links: false });

// If the Loom was posted as a thread reply, fetch the thread's first message:
// its author is the editor, and its text holds the task details.
async function getThreadInfo(ev) {
  const none = { editorId: null, parentText: "" };
  if (!ev.thread_ts || ev.thread_ts === ev.ts) return none;
  let id = ev.parent_user_id;
  let parentText = "";
  try {
    const r = await fetch(
      `https://slack.com/api/conversations.replies?channel=${ev.channel}&ts=${ev.thread_ts}&limit=1`,
      { headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}` } }
    );
    const j = await r.json();
    if (!j.ok) console.error("Slack conversations.replies error:", j.error);
    const parent = j.ok ? j.messages?.[0] : null;
    id = id || parent?.user;
    parentText = parent?.text || "";
  } catch (err) {
    console.error("Slack conversations.replies failed:", err);
  }
  return { editorId: id && id !== BUKUNMI_USER_ID ? id : null, parentText };
}

// First link in a line of Slack mrkdwn: <url|text>, <url>, or a bare URL.
function firstLink(line = "") {
  const m = line.match(/<(https?:\/\/[^|>]+)(?:\|[^>]*)?>/) || line.match(/(https?:\/\/[^\s>|]+)/);
  return m ? m[1] : null;
}

// Pull title / Completed Task Link / Notion Link out of the parent thread message.
function parseTaskDetails(text) {
  const lines = (text || "").split("\n").map((l) => l.trim());
  const nonEmpty = lines.filter(Boolean);
  const out = { title: nonEmpty[0] || null, taskLink: null, notionLink: null };
  for (let i = 0; i < nonEmpty.length; i++) {
    const plain = nonEmpty[i].replace(/^[*_~>•\-\s]+/, "");
    if (!out.notionLink && /^notion link\s*:/i.test(plain)) out.notionLink = firstLink(nonEmpty[i]);
    if (!out.taskLink && /^completed task link\s*:/i.test(plain))
      out.taskLink = firstLink(nonEmpty[i]) || firstLink(nonEmpty[i + 1]);
  }
  return out;
}

// Make text safe to use as a Slack link label.
const linkLabel = (s) => (s || "").replace(/[<>|]/g, "").replace(/^[*_~\s]+|[*_~\s]+$/g, "");

async function getPermalink(channel, ts) {
  const r = await fetch(`https://slack.com/api/chat.getPermalink?channel=${channel}&message_ts=${ts}`, {
    headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}` },
  });
  const j = await r.json();
  return j.ok ? j.permalink : null;
}

function extractLoomLinks(text) {
  const re = /https?:\/\/(?:www\.)?loom\.com\/(?:share|embed)\/[a-f0-9]+/gi;
  return [...new Set(text.match(re) || [])];
}

function verifySlack(req, raw) {
  const ts = req.headers["x-slack-request-timestamp"];
  const sig = req.headers["x-slack-signature"];
  if (!ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const mine = "v0=" + crypto.createHmac("sha256", SLACK_SIGNING_SECRET).update(`v0:${ts}:${raw}`).digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(mine), Buffer.from(sig));
  } catch {
    return false;
  }
}

function readRaw(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => resolve(d));
    req.on("error", reject);
  });
}
