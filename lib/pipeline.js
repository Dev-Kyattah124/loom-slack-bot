// The Slack pipeline for one Loom: review it with Gemini and post the result to RESULT_CHANNEL_ID.
// Shared by the Slack bot (api/slack.js) and the local CLI (scripts/review.js --repost).
// Env vars are read when functions run (not at import), so the CLI can load .env first.

import { getLoomMedia, getLoomVideoUrl, getLoomTranscript, askGemini, parseSections, processedStatus, shortError } from "./review.js";

export { shortError };

// Slack user IDs whose Loom posts trigger the bot: REVIEWER_USER_IDS (comma-separated),
// falling back to the older single BUKUNMI_USER_ID.
export function reviewerIds() {
  const raw = process.env.REVIEWER_USER_IDS || process.env.BUKUNMI_USER_ID || "";
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

export const isReviewer = (userId) => Boolean(userId) && reviewerIds().includes(userId);

// ---------- Trigger filter ----------
// Subtypes the bot reviews like a normal message (file_share: a Loom posted with an attached file).
const PROCESSED_SUBTYPES = new Set(["file_share"]);

// Decide what to do with a Slack message event:
//   { action: "process", links }                 reviewer's Loom: review it
//   { action: "ignored", links, msg, subtype }   reviewer's Loom in a message type the bot doesn't review: tell the admin
//   { action: "none" }                           anything else
// Edits (message_changed) carry the message in ev.message; they only count when the edit added a Loom link
// that wasn't there before, so link previews and typo fixes on an already-posted Loom don't trigger a DM.
export function classifyMessage(ev, { sourceChannel = process.env.SOURCE_CHANNEL_ID } = {}) {
  const none = { action: "none" };
  if (ev?.type !== "message" || !sourceChannel || ev.channel !== sourceChannel) return none;
  if (!ev.subtype || PROCESSED_SUBTYPES.has(ev.subtype)) {
    const links = isReviewer(ev.user) ? extractLoomLinks(ev.text || "") : [];
    return links.length ? { action: "process", links } : none;
  }
  const msg = ev.subtype === "message_changed" ? ev.message || {} : ev;
  if (!isReviewer(msg.user)) return none;
  let links = extractLoomLinks(msg.text || "");
  if (ev.subtype === "message_changed") {
    const before = new Set(extractLoomLinks(ev.previous_message?.text || ""));
    links = links.filter((l) => !before.has(l));
  }
  return links.length ? { action: "ignored", links, msg: { ...msg, channel: ev.channel }, subtype: ev.subtype } : none;
}

// Alert (see sendAlert) that a reviewer's Loom was skipped because of its message type, and log [ignored-loom].
// test: label the DM "[TEST]". Never throws. Returns { text, dmSent }.
export async function notifyIgnoredLoom({ links, msg, subtype }, { test = false } = {}) {
  const root = msg.thread_ts || msg.ts;
  const [reviewerName, permalink, rootLink] = await Promise.all([
    getDisplayName(msg.user),
    getPermalink(msg.channel, msg.ts).catch(() => null),
    getPermalink(msg.channel, root).catch(() => null),
  ]);
  const threadLink = rootLink?.split("?")[0] || `https://slack.com/archives/${msg.channel}/p${String(root).replace(".", "")}`;
  const text = [
    `${test ? "[TEST] " : ""}:warning: A reviewer's Loom was not processed`,
    `Reviewer: ${reviewerName}`,
    `Reason: ignored message type '${escapeMrkdwn(subtype)}'`,
    `Loom: ${links.join(" ")} · Original message: ${permalink ? `<${permalink}|Open in Slack>` : "(link not found)"}`,
    `To process it: \`node scripts/review.js --repost "${threadLink}" --dry-run\``,
  ].join("\n");
  console.warn(`[ignored-loom]${test ? " [TEST]" : ""} ${links.join(" ")} from ${reviewerName} (${msg.user}): ignored message type '${subtype}' · ${permalink || threadLink}`);
  return { text, dmSent: (await sendAlert(text)).ok };
}

// ---------- Main pipeline ----------
// ev: the Slack message ({ channel, ts, user, thread_ts?, parent_user_id? }).
// options.rechecked adds "(rechecked)" to the header; options.onProgress gets askGemini's stages.
// Only posts when there are AI Clips Team requests (see skipReason); otherwise logs why and returns
// { skipped: <log line>, unverified, dmSent }. options.force posts anyway.
// If the video failed and the transcript shows no AI requests, the video step is retried once after 3 minutes;
// if it fails again, an alert goes to the alerts DM (sendAlert). options.deadline (ms timestamp) caps that retry and the
// wait for a Loom that has no video yet (see getLoomMedia).
// options.dryRun builds the message but doesn't post it; returns { dryRun: true, parts, text, status, wouldSkip, wouldDm }.
// Returns part 1's chat.postMessage response ({ ok, channel, ts, parts, failedReplies, ... }).
// Reports over 3,500 characters are split; parts 2+ go as replies in part 1's thread.
export async function processLoom(link, ev, options = {}) {
  const started = Date.now();
  try {
    return await runLoom(link, ev, options);
  } finally {
    console.log(`[loom] processLoom took ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
}

const NO_REQUESTS = /no revision requests found/i;
const unverifiedText = (link, reason) =>
  `[skip-unverified] no AI requests found from transcript only for ${link}: video failed: ${reason}`;

// Why this result shouldn't be posted, as a log line ({ text, unverified }), or null if it should be.
// Unverified = Gemini never saw the video, so AI requests may have been missed.
// Output that can't be split into sections is still posted: it may contain AI requests.
export function skipReason({ link, requests, parsed, videoUrl, videoFailed, videoError }) {
  if (parsed ? parsed.AI.some((l) => !NO_REQUESTS.test(l)) : !NO_REQUESTS.test(requests)) return null;
  if (!videoUrl || videoFailed) {
    const reason = videoUrl ? videoError || "unknown reason" : "no video URL from Loom";
    return { unverified: true, reason, text: unverifiedText(link, reason) };
  }
  const editorLines = (parsed?.EDITING || []).filter((l) => !NO_REQUESTS.test(l)).length;
  const detail = editorLines ? `editor-only, ${editorLines} lines` : "no revision requests found";
  return { unverified: false, text: `[skip] no AI requests for ${link} (${detail})` };
}

// "0:05-0:17 (fix ...)" -> "*0:05-0:17* (fix ...)" (Slack bold). Only a time range at the very start of the line
// (M:SS, MM:SS or H:MM:SS); anything else, including a line that is already bold, is returned unchanged.
const TIME = String.raw`(?:\d{1,2}:)?\d{1,2}:\d{2}`;
const LEADING_RANGE = new RegExp(String.raw`^${TIME}\s*[-–—]\s*${TIME}(?=[\s(,:;.]|$)(?!:\d)`);
export const boldTimestamp = (line) => line.replace(LEADING_RANGE, "*$&*");

const RECHECK_WAIT_MS = 3 * 60 * 1000;
const RECHECK_MIN_MS = 60 * 1000; // don't start the wait unless the retry gets at least this long afterwards

// Wait 3 minutes, then run the whole video step and Gemini once more (no transcript-only fallback).
// Returns { result } (same fields as the first run) or { reason } if the video still can't be checked.
async function recheckVideo({ link, id, transcript, firstReason, deadline = Infinity, onProgress = () => {} }) {
  if (deadline - Date.now() < RECHECK_WAIT_MS + RECHECK_MIN_MS) {
    console.warn(`[recheck] not enough time left to retry the video for ${link}`);
    return { reason: `${firstReason} (no time left to retry)` };
  }
  console.warn(`[recheck] no AI requests from transcript only for ${link} (video failed: ${firstReason}); retrying the video in ${RECHECK_WAIT_MS / 1000}s`);
  onProgress("recheck-wait");
  await new Promise((r) => setTimeout(r, RECHECK_WAIT_MS));

  const retry = async () => {
    // Fetch the video link again: Loom's links are signed and expire
    const [videoUrl, newTranscript] = await Promise.all([getLoomVideoUrl(id), getLoomTranscript(id)]);
    if (!videoUrl) throw new Error("no video URL from Loom");
    const r = await askGemini({ videoUrl, transcript: newTranscript || transcript, id, requireVideo: true, onProgress });
    return { ...r, videoUrl };
  };
  let timer;
  const timeUp = new Promise((_, reject) => {
    if (deadline !== Infinity) timer = setTimeout(() => reject(new Error(`${firstReason} (retry ran out of time)`)), Math.max(0, deadline - Date.now()));
  });
  try {
    const result = await Promise.race([retry(), timeUp]);
    console.log(`[recheck] video worked on retry for ${link}`);
    return { result };
  } catch (err) {
    console.warn(`[recheck] video still failed for ${link}:`, err);
    return { reason: shortError(err) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Admin DM ----------
const escapeMrkdwn = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function buildAdminDm({ link, ev, reason, permalink, reviewerName, title }) {
  const root = ev.thread_ts || ev.ts;
  const rootLink = await getPermalink(ev.channel, root).catch(() => null);
  const threadLink = rootLink?.split("?")[0] || `https://slack.com/archives/${ev.channel}/p${root.replace(".", "")}`;
  return [
    ":warning: *Loom needs a recheck:* no AI requests found in the transcript, but the video couldn't be checked",
    `Reviewer: ${reviewerName}`,
    `Task: ${title || "(not found)"}`,
    `Loom: ${link}`,
    `Original message: ${permalink ? `<${permalink}|Open in Slack>` : "(link not found)"}`,
    `Video failed: ${escapeMrkdwn(reason)}`,
    `\`\`\`node scripts/review.js --repost "${threadLink}" --dry-run\`\`\``,
  ].join("\n");
}

// ---------- Alerts ----------
const MAX_ALERT_USERS = 8; // conversations.open allows up to 8 people in a group DM

// ALERT_USER_IDS: comma-separated member IDs who get the bot's alerts (duplicates removed, first 8 kept).
export function alertUserIds() {
  const ids = [...new Set((process.env.ALERT_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean))];
  if (ids.length > MAX_ALERT_USERS) console.warn(`[alert] ALERT_USER_IDS has ${ids.length} IDs; only the first ${MAX_ALERT_USERS} get alerts`);
  return ids.slice(0, MAX_ALERT_USERS);
}

// Open a DM (1 ID) or group DM (2-8 IDs, needs mpim:write) and post text there. Returns { ok, error }.
async function postToUsers(ids, text, { postToUserId = false } = {}) {
  const open = await slackApi("conversations.open", { users: ids.join(",") });
  if (!open.ok && !postToUserId) return { ok: false, error: `conversations.open: ${open.error}` };
  // Without im:write, posting to a single user ID may still reach the app's Messages tab
  const sent = await postSlack(open.ok ? open.channel.id : ids[0], text);
  if (sent.ok) return { ok: true };
  return { ok: false, error: [!open.ok && `conversations.open: ${open.error}`, `chat.postMessage: ${sent.error}`].filter(Boolean).join(", ") };
}

// Send a bot alert: to the ALERT_USER_IDS group DM (a normal DM if it has one ID), with a first line that
// mentions everyone in ALERT_USER_IDS; if that isn't set or fails, to ADMIN_USER_ID (without the mentions). Never throws; if nothing works, the message goes to the logs.
// Returns { ok, via: "group DM" | "DM" | "ADMIN_USER_ID DM" | null, problems: [...] }.
export async function sendAlert(text) {
  const problems = [];
  const ids = alertUserIds();
  const admin = (process.env.ADMIN_USER_ID || "").trim();
  if (ids.length) {
    const via = ids.length > 1 ? "group DM" : "DM";
    try {
      const mentions = ids.map((id) => `<@${id}>`).join(" ");
      const r = await postToUsers(ids, `${mentions}\n${text}`, { postToUserId: ids.length === 1 });
      if (r.ok) {
        console.log(`[alert] sent via ${via} (ALERT_USER_IDS, ${ids.length} people)`);
        return { ok: true, via, problems };
      }
      problems.push(`${via} (ALERT_USER_IDS): ${r.error}`);
    } catch (err) {
      problems.push(`${via} (ALERT_USER_IDS): ${err.message}`);
    }
  } else {
    problems.push("ALERT_USER_IDS is not set");
  }
  // Fall back to ADMIN_USER_ID, unless that's the single alert ID that just failed
  if (admin && !(ids.length === 1 && ids[0] === admin)) {
    try {
      const r = await postToUsers([admin], text, { postToUserId: true });
      if (r.ok) {
        console.warn(`[alert] sent via ADMIN_USER_ID DM (fallback: ${problems.join("; ")})`);
        return { ok: true, via: "ADMIN_USER_ID DM", problems };
      }
      problems.push(`ADMIN_USER_ID DM: ${r.error}`);
    } catch (err) {
      problems.push(`ADMIN_USER_ID DM: ${err.message}`);
    }
  } else if (!admin) {
    problems.push("ADMIN_USER_ID is not set");
  }
  console.error(`[alert] not sent (${problems.join("; ")}). Message was:\n${text}`);
  return { ok: false, via: null, problems };
}

async function runLoom(link, ev, { rechecked = false, dryRun = false, force = false, deadline, onProgress } = {}) {
  const id = link.match(/loom\.com\/(?:share|embed)\/([a-f0-9]+)/i)[1];

  const { videoUrl: firstVideoUrl, transcript: firstTranscript } = await getLoomMedia(id, { deadline, onProgress });

  let run = await askGemini({
    videoUrl: firstVideoUrl,
    transcript: firstTranscript,
    id,
    postedAt: Number(ev.ts) * 1000,
    onProgress,
  });
  run.videoUrl = firstVideoUrl;

  const check = (r) => (force ? null : skipReason({ link, requests: r.text, parsed: parseSections(r.text), ...r }));
  let skip = check(run);
  if (skip?.unverified) {
    const again = await recheckVideo({ link, id, transcript: run.transcript, firstReason: skip.reason, deadline, onProgress });
    if (again.result) {
      run = again.result;
      skip = check(run);
    } else {
      skip = { unverified: true, reason: again.reason, text: unverifiedText(link, again.reason) };
    }
  }
  if (skip && !skip.unverified && !dryRun) {
    console.log(skip.text);
    return { skipped: skip.text };
  }

  const { text: requests, videoUrl, videoFailed, videoError, transcript, transcriptLate } = run;
  const parsed = parseSections(requests);

  const [permalink, thread, reviewerName] = await Promise.all([
    getPermalink(ev.channel, ev.ts).catch(() => null),
    getThreadInfo(ev),
    getDisplayName(ev.user),
  ]);
  const task = parseTaskDetails(thread.parentText);

  // The video never got checked: tell the admin instead of posting to the results channel
  let dmText = null;
  if (skip?.unverified) {
    dmText = await buildAdminDm({ link, ev, reason: skip.reason, permalink, reviewerName, title: task.title });
    if (!dryRun) {
      console.warn(skip.text);
      return { skipped: skip.text, unverified: true, dmSent: (await sendAlert(dmText)).ok };
    }
  }

  const when = new Date(Number(ev.ts) * 1000).toLocaleString("en-US", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
    timeStyle: "short",
  });

  const greeting = process.env.AI_CLIPS_GROUP_ID
    ? `Hey <!subteam^${process.env.AI_CLIPS_GROUP_ID}> Can you please help me revise these clips`
    : "Hey team Can you please help me revise these clips";

  // Sections: heading, the heading to repeat if it continues in the next part (no @mentions), lines.
  const sections = [];
  const tail = [];
  if (!parsed) {
    sections.push({ heading: "*Requests*", contHeading: "*Requests* (cont.)", lines: requests.split("\n").map(boldTimestamp) });
  } else {
    if (parsed.EDITING.length) {
      const { editorId } = thread;
      sections.push({
        heading: editorId ? `*🎬 For the Editor* <@${editorId}>` : "*🎬 For the Editor*",
        contHeading: "*🎬 For the Editor* (cont.)",
        lines: parsed.EDITING.map(boldTimestamp),
      });
    }
    if (parsed.AI.length) {
      sections.push({ heading: "*🤖 AI Clips Team*", contHeading: "*🤖 AI Clips Team* (cont.)", lines: [greeting, ...parsed.AI.map(boldTimestamp)] });
      tail.push(
        thread.editorId
          ? `:warning: <@${thread.editorId}> Supply the needed Clips and avatar for clips revision ASAP`
          : ":warning: Editor, supply the needed Clips and avatar for clips revision ASAP"
      );
    }
  }
  tail.push(`Processed: ${processedStatus({ videoUrl, transcript, videoFailed, videoError, transcriptLate, yes: ":white_check_mark:", no: ":x:" })}`);

  const headerLines = [`*New requests from ${reviewerName}* (${when})${rechecked ? " (rechecked)" : ""}`];
  if (task.title) headerLines.push(task.title);
  if (task.taskLink) headerLines.push(`Completed Task Link: <${task.taskLink}|Task Link>`);
  if (task.notionLink) headerLines.push(`Notion Link: <${task.notionLink}|${linkLabel(task.title) || "Notion"}>`);
  headerLines.push(`Loom: ${link}${permalink ? ` · <${permalink}|Original message>` : ""}`);

  const parts = buildMessageParts({ header: headerLines.join("\n"), sections, tail: tail.join("\n\n") });

  if (dryRun) {
    return { dryRun: true, parts, text: parts.join("\n\n"), status: processedStatus({ videoUrl, transcript, videoFailed, videoError, transcriptLate }), wouldSkip: skip?.text || null, wouldDm: dmText };
  }
  return postReport(process.env.RESULT_CHANNEL_ID, parts);
}

// ---------- Long reports ----------
export const PART_LIMIT = 3500;
const LABEL_ROOM = 20; // room for "Part 12/12\n"

// Build the report text; if it's over `limit` characters, split it into parts on line boundaries.
// header goes only in part 1, tail (AI reminder + footer) only in the last part, and a section that
// continues into the next part repeats its contHeading. Parts after the first get "Part i/n".
export function buildMessageParts({ header, sections, tail, limit = PART_LIMIT }) {
  const whole = [header, ...sections.map((s) => [s.heading, ...s.lines].join("\n")), tail].join("\n\n");
  if (whole.length <= limit) return [whole];

  const max = limit - LABEL_ROOM;
  const parts = [];
  let cur = header;
  const flush = () => {
    if (cur) parts.push(cur);
    cur = "";
  };
  const fits = (add, sep) => !cur || cur.length + sep.length + add.length <= max;

  for (const s of sections) {
    // Start the section in a new part if its heading and first line don't fit (no orphan heading)
    const opening = [s.heading, s.lines[0]].filter((l) => l !== undefined).join("\n");
    if (!fits(opening, "\n\n")) flush();
    cur = cur ? `${cur}\n\n${s.heading}` : s.heading;
    for (const line of s.lines) {
      if (!fits(line, "\n")) {
        flush();
        cur = s.contHeading;
      }
      cur += `\n${line}`;
    }
  }
  if (!fits(tail, "\n\n")) flush();
  cur = cur ? `${cur}\n\n${tail}` : tail;
  flush();

  const n = parts.length;
  return parts.map((p, i) => (i === 0 ? p : `Part ${i + 1}/${n}\n${p}`));
}

// Post part 1 to the channel, the rest as replies in its thread.
// Returns part 1's chat.postMessage response plus { parts, failedReplies }.
export async function postReport(channel, parts) {
  const first = await postSlack(channel, parts[0]);
  if (!first.ok) return first;
  let failedReplies = 0;
  for (const text of parts.slice(1)) {
    const r = await slackApi("chat.postMessage", { channel, text, thread_ts: first.ts, unfurl_links: false });
    if (!r.ok) failedReplies++;
  }
  return { ...first, parts: parts.length, failedReplies };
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
  // Don't tag the reviewer as the editor when they started the thread themselves
  return { editorId: id && id !== ev.user ? id : null, parentText };
}

// Poster's display name for the header (users.info, needs users:read). Falls back to "Reviewer".
export async function getDisplayName(userId) {
  if (!userId) return "Reviewer";
  try {
    const r = await fetch(`https://slack.com/api/users.info?user=${userId}`, {
      headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
    });
    const j = await r.json();
    if (!j.ok) {
      console.error("Slack users.info error:", j.error);
      return "Reviewer";
    }
    const p = j.user?.profile || {};
    const name = p.display_name || p.real_name || j.user?.real_name || j.user?.name;
    return name ? name.replace(/[*_~<>]/g, "").trim() || "Reviewer" : "Reviewer";
  } catch (err) {
    console.error("Slack users.info failed:", err);
    return "Reviewer";
  }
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
