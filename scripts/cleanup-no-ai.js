// Delete the bot's past reports in RESULT_CHANNEL_ID that have no AI Clips Team section.
// Usage: node scripts/cleanup-no-ai.js [--since YYYY-MM-DD] [--skip-unverified] [--delete]
// Dry run by default: lists what would be deleted and deletes nothing.
// --since            first day to check, Asia/Manila (default 2026-12-03)
// --skip-unverified  leave out reports whose footer shows the video failed (video ❌)
// --delete           really delete. Reports with replies from anyone else are always kept.
// Reads SLACK_BOT_TOKEN and RESULT_CHANNEL_ID from .env (project root, or api/.env).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = [path.join(root, ".env"), path.join(root, "api", ".env")].find((f) => fs.existsSync(f));
if (envFile) process.loadEnvFile(envFile);

const DELETE_GAP_MS = 1200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

// ---------- Arguments ----------
const USAGE = "Usage: node scripts/cleanup-no-ai.js [--since YYYY-MM-DD] [--skip-unverified] [--delete]";
let since = "2026-12-03";
let doDelete = false;
let skipUnverified = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--delete") doDelete = true;
  else if (args[i] === "--skip-unverified") skipUnverified = true;
  else if (args[i] === "--since") since = args[++i];
  else fail(`Unknown option: ${args[i]}\n${USAGE}`);
}
const oldest = /^\d{4}-\d{2}-\d{2}$/.test(since || "") ? Date.parse(`${since}T00:00:00+08:00`) / 1000 : NaN;
if (Number.isNaN(oldest)) fail(`--since needs a date like 2026-12-03\n${USAGE}`);

const { SLACK_BOT_TOKEN, RESULT_CHANNEL_ID } = process.env;
if (!SLACK_BOT_TOKEN || !RESULT_CHANNEL_ID) fail("SLACK_BOT_TOKEN and RESULT_CHANNEL_ID must be set in .env");

// ---------- Slack ----------
// Waits and tries again when Slack rate-limits us; returns Slack's JSON otherwise.
async function slack(method, params = {}) {
  for (;;) {
    const r = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}` },
      body: new URLSearchParams(params),
    });
    if (r.status !== 429) return r.json();
    await sleep((Number(r.headers.get("retry-after")) || 5) * 1000);
  }
}

// Every page of a conversations.* list. Throws on any error, so a partial list is never acted on.
async function allMessages(method, params) {
  const out = [];
  let cursor = "";
  do {
    const j = await slack(method, { ...params, limit: 200, ...(cursor && { cursor }) });
    if (!j.ok) throw new Error(`${method}: ${j.error}`);
    out.push(...j.messages);
    cursor = j.response_metadata?.next_cursor || "";
  } while (cursor);
  return out;
}

// ---------- Report details ----------
const hasAiSection = (m) => /AI Clips Team/i.test(m.text || "");
const oneLine = (s) =>
  (s || "").replace(/<[^|>]+\|([^>]+)>/g, "$1").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/[*_]/g, "").trim();

function describe(msg, parts) {
  const lines = msg.text.split("\n").map((l) => l.trim());
  const body = [msg, ...parts].map((m) => m.text || "").join("\n");
  const second = lines[1] || "";
  const video = body.match(/Processed:\s*video\s*(:white_check_mark:|✅|:x:|❌)/)?.[1];
  return {
    date: new Date(Number(msg.ts) * 1000).toLocaleString("en-US", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" }),
    reviewer: oneLine(lines[0].match(/^\*New requests from ([^*]+)\*/)?.[1]) || "?",
    title: /^(Loom|Completed Task Link|Notion Link|Hey)\b/i.test(second) ? "(no title)" : oneLine(second) || "(no title)",
    loom: body.match(/https?:\/\/(?:www\.)?loom\.com\/(?:share|embed)\/[a-f0-9]+/i)?.[0] || "(no Loom link)",
    complete: /Processed:/.test(body),
    video: !video ? "?" : /white|✅/.test(video) ? "✅" : "❌",
    // Not split into Editor / AI sections, so the missing AI heading doesn't prove there's no AI work
    unsplit: !/For the Editor/i.test(body) && !/no revision requests found/i.test(body),
  };
}

// ---------- Find ----------
const auth = await slack("auth.test");
if (!auth.ok) fail(`Slack auth.test error: ${auth.error}`);
const isOurs = (m) => (!m.subtype || m.subtype === "bot_message") && (m.user === auth.user_id || Boolean(m.bot_id && m.bot_id === auth.bot_id));

console.log(`${doDelete ? "DELETE MODE" : "DRY RUN: nothing will be deleted"} · channel ${RESULT_CHANNEL_ID} · since ${since} (Manila) · bot ${auth.user_id}`);

let history;
try {
  history = await allMessages("conversations.history", { channel: RESULT_CHANNEL_ID, oldest });
} catch (err) {
  fail(`Couldn't read the channel: ${err.message}`);
}
history.sort((a, b) => Number(a.ts) - Number(b.ts));
const isReport = (m) => isOurs(m) && (m.text || "").startsWith("*New requests from") && (!m.thread_ts || m.thread_ts === m.ts);
const isError = (m) => /Couldn't process Loom/.test(m.text || "");
const reports = history.filter(isReport);

// Before the bot split long reports itself, Slack cut texts over ~4,000 characters into separate channel
// messages posted at the same moment. Those belong to the report just before them (the AI section may be there).
function overflowOf(report) {
  const out = [];
  for (let i = history.indexOf(report) + 1; i < history.length; i++) {
    const m = history[i];
    if (!isOurs(m) || isReport(m) || isError(m) || Number(m.ts) - Number(report.ts) > 2) break;
    out.push(m);
  }
  return out;
}
const threadReplies = async (m) =>
  m.reply_count ? (await allMessages("conversations.replies", { channel: RESULT_CHANNEL_ID, ts: m.ts })).filter((r) => r.ts !== m.ts) : [];

const selected = [];
const kept = [];
const failed = [];
let withAi = 0;
let unverified = 0;
for (const msg of reports) {
  const overflow = overflowOf(msg);
  let replies = [];
  try {
    for (const m of [msg, ...overflow]) replies.push(...(await threadReplies(m)));
  } catch (err) {
    failed.push({ ...describe(msg, []), msg, why: `couldn't read its thread (${err.message})` });
    continue;
  }
  const ours = [...replies.filter(isOurs), ...overflow]; // everything to delete before the main message
  if ([msg, ...ours].some(hasAiSection)) {
    withAi++;
    continue;
  }
  const item = { ...describe(msg, ours), msg, replies: ours, parts: 1 + ours.length };
  if (skipUnverified && item.video === "❌") {
    unverified++;
    continue;
  }
  if (replies.some((m) => !isOurs(m))) kept.push({ ...item, why: "has human replies" });
  else if (!item.complete) kept.push({ ...item, why: "no footer, so part of the report may be missing" });
  else selected.push(item);
}

for (const item of [...selected, ...kept, ...failed]) {
  const j = await slack("chat.getPermalink", { channel: RESULT_CHANNEL_ID, message_ts: item.msg.ts });
  item.permalink = j.ok ? j.permalink : "(no link)";
}

// ---------- List ----------
const print = (items) =>
  items.forEach((r, i) => {
    console.log(`${String(i + 1).padStart(3)}. ${r.date} | ${r.reviewer} | ${r.title} | parts: ${r.parts ?? "?"} | video ${r.video}${r.unsplit ? " | ⚠ not split into sections" : ""}${r.why ? ` | ${r.why}` : ""}`);
    console.log(`     ${r.loom} | ${r.permalink}`);
  });

console.log(`\nChecked ${history.length} messages: ${reports.length} reports, ${withAi} with an AI Clips Team section${skipUnverified ? `, ${unverified} left out (video ❌)` : ""}`);
console.log(`\n${doDelete ? "Deleting" : "Would delete"} ${selected.length} report(s):`);
print(selected);
if (kept.length) {
  console.log(`\nkept: ${kept.length}`);
  print(kept);
}

// ---------- Delete ----------
let deleted = 0;
let deletedMessages = 0;
if (doDelete) {
  console.log("");
  const remove = async (ts) => {
    const j = await slack("chat.delete", { channel: RESULT_CHANNEL_ID, ts }).catch((err) => ({ ok: false, error: err.message }));
    await sleep(DELETE_GAP_MS);
    if (j.ok) deletedMessages++;
    return j.ok ? null : j.error;
  };
  for (const item of selected) {
    const errors = [];
    for (const r of item.replies) {
      const error = await remove(r.ts);
      if (error) errors.push(`part ${r.ts}: ${error}`);
    }
    // Keep the main message if another part is left, so that part isn't orphaned
    if (!errors.length) {
      const error = await remove(item.msg.ts);
      if (error) errors.push(`main message: ${error}`);
    }
    if (errors.length) failed.push({ ...item, why: errors.join("; ") });
    else deleted++;
    console.log(`${errors.length ? `❌ ${errors.join("; ")}` : "deleted"} · ${item.date} · ${item.title}`);
  }
}
if (failed.length) {
  console.log(`\nfailed: ${failed.length}`);
  print(failed);
}

console.log(
  `\nSUMMARY: ${doDelete ? `deleted ${deleted} report(s) (${deletedMessages} messages)` : `would delete ${selected.length} report(s)`} · kept ${kept.length} (${kept.filter((k) => k.why === "has human replies").length} with human replies) · failed ${failed.length}`
);
if (!doDelete) console.log("Nothing was deleted. Add --delete to delete the reports listed above.");
process.exitCode = failed.length ? 1 : 0;
