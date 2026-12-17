// Re-run the Slack bot's pipeline for one thread and post a "(rechecked)" result.
// Used by: node scripts/review.js --repost <slack-thread-link>

import { processLoom, parseSlackLink, getReplies, getPermalink, extractLoomLinks, shortError, reviewerIds, isReviewer } from "../lib/pipeline.js";

const PROGRESS = {
  "media-retry": "Loom has no video or transcript yet, waiting 60s and trying again...",
  waiting: "Loom was just posted, waiting 15s...",
  uploading: "uploading to Gemini...",
  processing: "waiting for Gemini to process the video...",
  "video-retry": "video step failed, retrying in 20s...",
  "transcript-retry": "no transcript yet, waiting 60s and fetching it again...",
  "recheck-wait": "no AI requests in the transcript, but the video failed: retrying the video in 3 minutes...",
  "video-failed": "video upload failed, using transcript only...",
  thinking: "thinking...",
};

// dryRun: do everything except post; print the Slack message text instead.
// force: post even if there are no AI Clips Team requests (normally skipped, like the bot).
export async function runRepost(threadLink, { dryRun = false, force = false } = {}) {
  const needed = dryRun ? ["SLACK_BOT_TOKEN"] : ["SLACK_BOT_TOKEN", "RESULT_CHANNEL_ID"];
  const missing = needed.filter((k) => !process.env[k]);
  if (!reviewerIds().length) missing.push("REVIEWER_USER_IDS");
  if (missing.length) {
    console.error(`Missing in .env: ${missing.join(", ")}`);
    return 1;
  }

  const thread = parseSlackLink(threadLink);
  if (!thread) {
    console.error("That doesn't look like a Slack message link (…/archives/<channel>/p<digits>).");
    return 1;
  }
  if (dryRun) console.log("DRY RUN: nothing will be posted to Slack");
  console.log(`… fetching thread ${thread.channel} ${thread.ts}`);

  const j = await getReplies(thread.channel, thread.ts, 200);
  if (!j.ok) {
    console.error(`Slack conversations.replies error: ${j.error}`);
    return 1;
  }

  const msg = [...(j.messages || [])]
    .reverse()
    .find((m) => isReviewer(m.user) && extractLoomLinks(m.text || "").length);
  if (!msg) {
    console.log("No Loom from a reviewer found in this thread");
    return 0;
  }

  const ev = { ...msg, channel: thread.channel };
  const links = extractLoomLinks(msg.text || "");
  const msgLink = await getPermalink(ev.channel, msg.ts);
  const isReply = msg.thread_ts && msg.thread_ts !== msg.ts;
  console.log(`  picked reviewer ${msg.user}'s message from ${new Date(Number(msg.ts) * 1000).toLocaleString()} (ts ${msg.ts}, ${isReply ? "thread reply" : "thread starter"})`);
  if (msgLink) console.log(`  message: ${msgLink}`);
  console.log(`  text: ${(msg.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
  console.log(`  Loom link(s): ${links.join(", ")}`);

  let code = 0;
  for (const link of links) {
    console.log(`\n… processing ${link}`);
    try {
      const res = await processLoom(link, ev, { rechecked: true, dryRun, force, onProgress: (s) => console.log(`… ${PROGRESS[s] || s}`) });
      if (res?.skipped) {
        if (res.unverified) {
          console.log(`Not posted: no AI requests in the transcript, but the video couldn't be checked. ${res.dmSent ? "Sent a DM to ADMIN_USER_ID." : "The admin DM was NOT sent (see above)."}`);
          if (!res.dmSent) code = 1;
        } else {
          console.log("Not posted: no AI requests. Add --force to post it anyway.");
        }
        continue;
      }
      if (res?.dryRun) {
        if (res.wouldSkip) console.log(`WOULD SKIP (no AI requests)\n  ${res.wouldSkip}`);
        if (res.wouldDm) console.log(`\n----- WOULD DM ADMIN_USER_ID (not sent) -----\n${res.wouldDm}\n--------------------------------------`);
        console.log(`  status: ${res.status}`);
        const n = res.parts.length;
        if (n > 1) console.log(`  report is long: split into ${n} parts (part 1 in the channel, parts 2-${n} as thread replies)`);
        res.parts.forEach((part, i) => {
          const label = n > 1 ? `Slack message part ${i + 1}/${n}${i ? ", thread reply" : ""}` : "Slack message";
          console.log(`\n----- ${label} (not posted, ${part.length} chars) -----\n${part}\n--------------------------------------`);
        });
        continue;
      }
      if (!res?.ok) {
        console.error(`❌ Slack chat.postMessage error: ${res?.error}`);
        code = 1;
        continue;
      }
      const posted = await getPermalink(res.channel, res.ts);
      console.log(`✅ Posted: ${posted || `${res.channel} ${res.ts}`}`);
      if (res.parts > 1) console.log(`   + ${res.parts - 1} part(s) as thread replies`);
      if (res.failedReplies) {
        console.error(`❌ ${res.failedReplies} thread reply part(s) failed to post (see errors above)`);
        code = 1;
      }
    } catch (err) {
      console.error(`❌ ${shortError(err)}`);
      console.error(err);
      code = 1;
    }
  }
  return code;
}
