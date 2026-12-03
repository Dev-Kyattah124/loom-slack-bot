// Slack → Loom → Gemini → Slack automation
// Watches SOURCE channel for Loom links from Bukunmi, extracts his requests, posts to RESULT channel.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { waitUntil } from "@vercel/functions";
import { GoogleGenAI, createUserContent, createPartFromUri } from "@google/genai";

export const config = { api: { bodyParser: false } };

const {
  SLACK_BOT_TOKEN,
  SLACK_SIGNING_SECRET,
  SOURCE_CHANNEL_ID,
  RESULT_CHANNEL_ID,
  BUKUNMI_USER_ID,
  GEMINI_API_KEY,
  GEMINI_MODEL = "gemini-2.5-flash",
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
            console.error(err);
            await postSlack(RESULT_CHANNEL_ID, `⚠️ Couldn't process Loom: ${link}\nError: ${err.message}`);
          }
        }
      })()
    );
  }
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
  const inputsLine = `Processed: video ${videoUrl ? "✅" : "❌"} · transcript ${transcript ? "✅" : "❌"}`;
  if (!videoUrl && !transcript) throw new Error("Could not get video or transcript from Loom (is the video public?)");

  const requests = await askGemini({ videoUrl, transcript, id });

  const permalink = await getPermalink(ev.channel, ev.ts);
  const when = new Date(Number(ev.ts) * 1000).toLocaleString("en-US", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
    timeStyle: "short",
  });

  const text =
    `*New requests from Bukunmi* (${when})\n` +
    `Loom: ${link}${permalink ? ` · <${permalink}|Original message>` : ""}\n\n` +
    requests +
    `\n\n_${inputsLine}_`;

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
    // Strip VTT timing lines if present; keep JSON as-is
    return t
      .split("\n")
      .filter((l) => l.trim() && !/^WEBVTT/.test(l) && !/-->/.test(l) && !/^\d+$/.test(l.trim()))
      .join(" ")
      .slice(0, 100000);
  } catch {
    return null;
  }
}

// ---------- Gemini ----------
const PROMPT = `You are reviewing a Loom video recorded by Bukunmi for our team.
Watch the video carefully (both what is SAID and what is SHOWN on screen) and use the transcript (if provided) to be accurate.

List EVERY request, task, change, or instruction Bukunmi asks for.
Rules:
- Numbered list, one request per line, plain text.
- Be specific: include what to change, where (page/section/element shown on screen), and any details (colors, text, numbers, deadlines).
- If he points at something on screen, describe what it is.
- Do not add requests he didn't make. No commentary.
- After the list, add one line: "Summary: <one sentence>".
- If there are no requests, reply exactly: "No requests found in this video."`;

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
