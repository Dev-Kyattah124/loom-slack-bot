// Run the Loom → Gemini review locally, without Slack.
// Usage: node scripts/review.js <loom-url> [--debug]     (or: npm run review -- <loom-url> [--debug])
// --debug prints each step with timing and raw errors, and stops at the first failing step.
// --test-alert posts "[TEST] Loom Request Bot alert test" to the alerts DM (ALERT_USER_IDS, else ADMIN_USER_ID).
// --simulate-ignored sends the alerts DM a [TEST] alert for a fake reviewer Loom in an ignored message type.
// --repost <slack-thread-link> re-runs the full Slack pipeline for that thread and posts a "(rechecked)" result.
//   add --dry-run to print the Slack message instead of posting it.
//   add --force to post even when there are no AI Clips Team requests (skipped by default).
// Reads GEMINI_API_KEY, GEMINI_MODEL, GEMINI_THINKING from .env (project root, or api/.env).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = [path.join(root, ".env"), path.join(root, "api", ".env")].find((f) => fs.existsSync(f));
if (envFile) process.loadEnvFile(envFile);

// Import after .env is loaded (lib/review.js reads env when its functions run, but keep it explicit)
const { loomIdFromUrl, getLoomMedia, askGemini, parseSections, processedStatus } = await import(
  "../lib/review.js"
);

const args = process.argv.slice(2);

if (args.includes("--test-alert")) {
  const { alertUserIds, sendAlert } = await import("../lib/pipeline.js");
  const ids = alertUserIds();
  console.log(`ALERT_USER_IDS: ${ids.length ? ids.join(", ") : "(not set)"} · ADMIN_USER_ID: ${process.env.ADMIN_USER_ID || "(not set)"}`);
  const r = await sendAlert("[TEST] Loom Request Bot alert test");
  for (const p of r.problems) console.log(`  problem: ${p}`);
  if (r.problems.some((p) => p.includes("missing_scope"))) console.log("  missing_scope: add the mpim:write scope (group DMs) in the Slack app, then reinstall it");
  console.log(r.ok ? `✅ Sent via ${r.via}` : "❌ Not sent");
  process.exit(r.ok ? 0 : 1);
}

if (args.includes("--simulate-ignored")) {
  const { runSimulateIgnored } = await import("./simulate-ignored.js");
  process.exit(await runSimulateIgnored());
}

if (!process.env.GEMINI_API_KEY) {
  console.error("GEMINI_API_KEY is missing. Copy .env.example to .env and fill it in.");
  process.exit(1);
}

const repostAt = args.indexOf("--repost");
if (repostAt !== -1) {
  const threadLink = args.find((a) => /slack\.com\/archives\//.test(a)) || args.slice(repostAt + 1).find((a) => !a.startsWith("--"));
  if (!threadLink) {
    console.error("Usage: node scripts/review.js --repost <slack-thread-link> [--dry-run] [--force]");
    process.exit(1);
  }
  const { runRepost } = await import("./review-repost.js");
  process.exit(await runRepost(threadLink, { dryRun: args.includes("--dry-run"), force: args.includes("--force") }));
}

const debug = args.includes("--debug");
const link = args.find((a) => !a.startsWith("--"));
const id = link && loomIdFromUrl(link);
if (!id) {
  console.error(
    "Usage: node scripts/review.js <loom-url> [--debug]\nExample: node scripts/review.js https://www.loom.com/share/abc123"
  );
  process.exit(1);
}

if (debug) {
  const { runDebug } = await import("./review-debug.js");
  await runDebug(id);
  process.exit();
}

const PROGRESS = {
  "media-retry": "Loom has no video yet, waiting 60s and trying again...",
  waiting: "Loom was just posted, waiting 15s...",
  uploading: "uploading to Gemini...",
  processing: "waiting for Gemini to process the video...",
  "video-retry": "video step failed, retrying in 20s...",
  "transcript-retry": "no transcript yet, waiting 60s and fetching it again...",
  "video-failed": "video upload failed, using transcript only...",
  thinking: "thinking...",
};

const started = Date.now();
const step = (msg) => console.log(`… ${msg}`);

try {
  console.log(`Loom ${id} · model ${process.env.GEMINI_MODEL || "gemini-2.5-flash"} · thinking ${process.env.GEMINI_THINKING || "high"}`);
  step("getting video...");
  step("getting transcript...");
  const onProgress = (stage) => step(PROGRESS[stage] || stage);
  const { videoUrl, transcript: firstTranscript } = await getLoomMedia(id, { onProgress });
  console.log(`  video: ${videoUrl ? "found" : "not found"} · transcript: ${firstTranscript ? `${firstTranscript.length} chars` : "not found"}`);

  const { text: raw, videoFailed, videoError, transcript, transcriptLate } = await askGemini({
    videoUrl,
    transcript: firstTranscript,
    id,
    onProgress,
  });

  console.log("");
  const sections = parseSections(raw);
  if (!sections) {
    console.log("Requests");
    console.log(raw);
  } else {
    if (sections.EDITING.length) console.log(`🎬 For the Editor\n${sections.EDITING.join("\n")}\n`);
    if (sections.AI.length) console.log(`🤖 AI Clips Team\n${sections.AI.join("\n")}\n`);
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`Processed: ${processedStatus({ videoUrl, transcript, videoFailed, videoError, transcriptLate })} · took ${secs}s`);
} catch (err) {
  console.error(`\n❌ ${err.message || err}`);
  process.exit(1);
}
