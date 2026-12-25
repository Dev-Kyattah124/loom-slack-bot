// node scripts/review.js --simulate-ignored
// Runs a fake message from reviewer Danica (else the first reviewer) with a Loom link and subtype thread_broadcast through the bot's trigger filter,
// then sends the real "[TEST]" alert to the alerts DM (ALERT_USER_IDS, else ADMIN_USER_ID). Nothing is posted to the results channel.

import { classifyMessage, notifyIgnoredLoom, reviewerIds, getDisplayName } from "../lib/pipeline.js";

export async function runSimulateIgnored() {
  const ids = reviewerIds();
  const names = await Promise.all(ids.map((id) => getDisplayName(id)));
  const reviewer = ids[names.findIndex((n) => /^danica\b/i.test(n))] || ids[0];
  if (!reviewer) {
    console.error("REVIEWER_USER_IDS is empty: add at least one reviewer to .env");
    return 1;
  }
  if (!process.env.ALERT_USER_IDS && !process.env.ADMIN_USER_ID) {
    console.error("ALERT_USER_IDS and ADMIN_USER_ID are both missing in .env");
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
  console.log(`\n----- Alert DM -----\n${text}\n-------------------------------`);
  console.log(dmSent ? "✅ DM sent (nothing posted to the results channel)" : "❌ DM was NOT sent (see the error above)");
  return dmSent ? 0 : 1;
}
