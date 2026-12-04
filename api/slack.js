// Slack → Loom → Gemini → Slack automation
// Watches SOURCE channel for Loom links from Bukunmi, extracts his requests, posts to RESULT channel.

import crypto from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { processLoom, postSlack, shortError, extractLoomLinks } from "../lib/pipeline.js";

export const config = { api: { bodyParser: false } };

const {
  SLACK_SIGNING_SECRET,
  SOURCE_CHANNEL_ID,
  RESULT_CHANNEL_ID,
  BUKUNMI_USER_ID,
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
