// node scripts/review.js --simulate-ignored
// Runs a fake reviewer message with a Loom link and subtype thread_broadcast through the bot's trigger filter,
// then sends the real "[TEST]" DM to ADMIN_USER_ID. Nothing is posted to the results channel.

import { classifyMessage, notifyIgnoredLoom, reviewerIds } from "../lib/pipeline.js";

export async function runSimulateIgnored() {
  const reviewer = reviewerIds()[0];
  if (!reviewer) {
    console.error("REVIEWER_USER_IDS is empty: add at least one reviewer to .env");
    return 1;
  }
  if (!process.env.ADMIN_USER_ID) {
    console.error("ADMIN_USER_ID is missing in .env");
    return 1;
  }
  // SOURCE_CHANNEL_ID may only be set in Vercel; a placeholder still runs the same filter code
  const channel = process.env.SOURCE_CHANNEL_ID || "C0SIMULATED";
  if (!process.env.SOURCE_CHANNEL_ID) console.log("SOURCE_CHANNEL_ID isn't set locally; using a placeholder channel for the test");

  const ev = {
    type: "message",
    subtype: "thread_broadcast",
    channel,
    user: reviewer,
    ts: (Date.now() / 1000).toFixed(6),
    text: "[TEST] simulated reviewer feedback <https://www.loom.com/share/00000000000000000000000000000000|loom.com/share/…>",
  };
  console.log(`Simulated event: subtype ${ev.subtype} · reviewer ${reviewer} · channel ${channel}`);

  const decision = classifyMessage(ev, { sourceChannel: channel });
  console.log(`Filter decision: ${decision.action}`);
  if (decision.action !== "ignored") {
    console.error(`Expected "ignored" but the filter said "${decision.action}"; no DM sent`);
    return 1;
  }

  const { text, dmSent } = await notifyIgnoredLoom(decision, { test: true });
  console.log(`\n----- DM to ADMIN_USER_ID -----\n${text}\n-------------------------------`);
  console.log(dmSent ? "✅ DM sent (nothing posted to the results channel)" : "❌ DM was NOT sent (see the error above)");
  return dmSent ? 0 : 1;
}
