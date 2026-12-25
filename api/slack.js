// Slack → Loom → Gemini → Slack automation
// Watches SOURCE channel for Loom links from reviewers, extracts their requests, posts to RESULT channel.

import crypto from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { processLoom, postSlack, shortError, classifyMessage, notifyIgnoredLoom, sendAlert, getPermalink } from "../lib/pipeline.js";

export const config = { api: { bodyParser: false } };

// Stop the 3-minute video recheck before Vercel kills the function (maxDuration 800s in vercel.json),
// leaving time to send the alert DM.
const WORK_BUDGET_MS = 770 * 1000;

const {
  SLACK_SIGNING_SECRET,
  SOURCE_CHANNEL_ID,
  RESULT_CHANNEL_ID,
} = process.env;

// ---------- HTTP entry ----------
export default async function handler(req, res) {
  const deadline = Date.now() + WORK_BUDGET_MS;
  if (req.method !== "POST") return res.status(200).send("Loom bot is running");

  const raw = await readRaw(req);
  if (!verifySlack(req, raw)) return res.status(401).send("bad signature");

  const body = JSON.parse(raw);

  // Slack URL verification (first-time setup)
  if (body.type === "url_verification") return res.status(200).json({ challenge: body.challenge });

  // Slack retries if we're slow — ignore retries to avoid duplicate posts
  if (req.headers["x-slack-retry-num"]) return res.status(200).send("ok");

  const ev = body.event || {};
  const decision = classifyMessage(ev, { sourceChannel: SOURCE_CHANNEL_ID });
  const links = decision.action === "process" ? decision.links : [];

  // Ack Slack immediately (<3s), keep working in background
  res.status(200).send("ok");

  // A reviewer's Loom in a message type the bot doesn't review (thread_broadcast, an edit that added the link, ...)
  if (decision.action === "ignored") waitUntil(notifyIgnoredLoom(decision).catch((err) => console.error("[ignored-loom] failed:", err)));

  if (links.length) {
    waitUntil(
      // Side by side, so one Loom waiting for its video recheck doesn't use up another's time
      Promise.all(
        links.map(async (link) => {
          try {
            await processLoom(link, ev, { deadline });
          } catch (err) {
            console.error(`[loom] Failed to process ${link}:`, err);
            const text = `⚠️ Couldn't process Loom: ${link}\nError: ${shortError(err)}`;
            // Both: the results channel as before, and the alerts DM with a link to the original message
            const permalink = await getPermalink(ev.channel, ev.ts).catch(() => null);
            await Promise.all([
              postSlack(RESULT_CHANNEL_ID, text),
              sendAlert(permalink ? `${text}\nOriginal message: <${permalink}|Open in Slack>` : text),
            ]);
          }
        })
      )
    );
  }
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
