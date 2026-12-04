// Slack → Loom → Gemini → Slack automation
// Watches SOURCE channel for Loom links from Bukunmi, extracts his requests, posts to RESULT channel.

import crypto from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { ApiError } from "@google/genai";
import { getLoomVideoUrl, getLoomTranscript, askGemini, parseSections, processedStatus } from "../lib/review.js";

export const config = { api: { bodyParser: false } };

const {
  SLACK_BOT_TOKEN,
  SLACK_SIGNING_SECRET,
  SOURCE_CHANNEL_ID,
  RESULT_CHANNEL_ID,
  BUKUNMI_USER_ID,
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

  const { text: requests, videoFailed } = await askGemini({ videoUrl, transcript, id });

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
    `\n\nProcessed: ${processedStatus({ videoUrl, transcript, videoFailed, yes: ":white_check_mark:", no: ":x:" })}`;

  await postSlack(RESULT_CHANNEL_ID, text);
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
