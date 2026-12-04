// The Slack pipeline for one Loom: review it with Gemini and post the result to RESULT_CHANNEL_ID.
// Shared by the Slack bot (api/slack.js) and the local CLI (scripts/review.js --repost).
// Env vars are read when functions run (not at import), so the CLI can load .env first.

import { ApiError } from "@google/genai";
import { getLoomVideoUrl, getLoomTranscript, askGemini, parseSections, processedStatus } from "./review.js";

// Short, Slack-friendly error text. Gemini API errors become "Gemini <code>: <first sentence>".
export function shortError(err) {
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
// ev: the Slack message ({ channel, ts, thread_ts?, parent_user_id? }).
// options.rechecked adds "(rechecked)" to the header; options.onProgress gets askGemini's stages.
// Returns the chat.postMessage response ({ ok, channel, ts, ... }).
export async function processLoom(link, ev, options = {}) {
  const started = Date.now();
  try {
    return await runLoom(link, ev, options);
  } finally {
    console.log(`[loom] processLoom took ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
}

async function runLoom(link, ev, { rechecked = false, onProgress } = {}) {
  const id = link.match(/loom\.com\/(?:share|embed)\/([a-f0-9]+)/i)[1];

  const [videoUrl, transcript] = await Promise.all([getLoomVideoUrl(id), getLoomTranscript(id)]);
  console.log(`[loom] ${id} videoUrl: ${Boolean(videoUrl)}, transcript length: ${transcript ? transcript.length : 0}`);
  if (!videoUrl && !transcript) throw new Error("Could not get video or transcript from Loom (is the video public?)");

  const { text: requests, videoFailed } = await askGemini({ videoUrl, transcript, id, onProgress });

  const [permalink, thread] = await Promise.all([getPermalink(ev.channel, ev.ts), getThreadInfo(ev)]);
  const task = parseTaskDetails(thread.parentText);
  const when = new Date(Number(ev.ts) * 1000).toLocaleString("en-US", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
    timeStyle: "short",
  });

  const greeting = process.env.AI_CLIPS_GROUP_ID
    ? `Hey <!subteam^${process.env.AI_CLIPS_GROUP_ID}> Can you please help me revise these clips`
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

  const headerLines = [`*New requests from Bukunmi* (${when})${rechecked ? " (rechecked)" : ""}`];
  if (task.title) headerLines.push(task.title);
  if (task.taskLink) headerLines.push(`Completed Task Link: <${task.taskLink}|Task Link>`);
  if (task.notionLink) headerLines.push(`Notion Link: <${task.notionLink}|${linkLabel(task.title) || "Notion"}>`);
  headerLines.push(`Loom: ${link}${permalink ? ` · <${permalink}|Original message>` : ""}`);

  const text =
    headerLines.join("\n") +
    "\n\n" +
    blocks.join("\n\n") +
    `\n\nProcessed: ${processedStatus({ videoUrl, transcript, videoFailed, yes: ":white_check_mark:", no: ":x:" })}`;

  return postSlack(process.env.RESULT_CHANNEL_ID, text);
}

// ---------- Slack helpers ----------
export async function slackApi(method, payload) {
  const r = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
    body: JSON.stringify(payload),
  });
  const j = await r.json();
  if (!j.ok) console.error(`Slack ${method} error:`, j.error);
  return j;
}

export const postSlack = (channel, text) => slackApi("chat.postMessage", { channel, text, unfurl_links: false });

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
      { headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` } }
    );
    const j = await r.json();
    if (!j.ok) console.error("Slack conversations.replies error:", j.error);
    const parent = j.ok ? j.messages?.[0] : null;
    id = id || parent?.user;
    parentText = parent?.text || "";
  } catch (err) {
    console.error("Slack conversations.replies failed:", err);
  }
  return { editorId: id && id !== process.env.BUKUNMI_USER_ID ? id : null, parentText };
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

export async function getPermalink(channel, ts) {
  const r = await fetch(`https://slack.com/api/chat.getPermalink?channel=${channel}&message_ts=${ts}`, {
    headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
  });
  const j = await r.json();
  return j.ok ? j.permalink : null;
}

// Slack message link → { channel, ts }, e.g.
// https://x.slack.com/archives/C075XKAJJ14/p1796251453427659 → { channel: "C075XKAJJ14", ts: "1796251453.427659" }
// A link to a reply carries ?thread_ts=<parent ts>; that's used so the whole thread is fetched.
export function parseSlackLink(link) {
  const m = String(link).match(/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/i);
  if (!m) return null;
  const parent = String(link).match(/[?&]thread_ts=(\d+\.\d+)/);
  return { channel: m[1], ts: parent ? parent[1] : `${m[2]}.${m[3]}` };
}

export async function getReplies(channel, ts, limit = 200) {
  const r = await fetch(`https://slack.com/api/conversations.replies?channel=${channel}&ts=${ts}&limit=${limit}`, {
    headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
  });
  return r.json();
}

export function extractLoomLinks(text) {
  const re = /https?:\/\/(?:www\.)?loom\.com\/(?:share|embed)\/[a-f0-9]+/gi;
  return [...new Set(text.match(re) || [])];
}
