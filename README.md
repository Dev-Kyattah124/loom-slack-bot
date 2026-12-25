# Loom → Gemini → Slack bot

When a reviewer posts a Loom link in the source channel, the bot downloads the video and transcript, Gemini lists their revision requests (split into Editor and AI Clips Team), and the result is posted to the results channel under the reviewer's name.

## 1. Slack channels
- Create the results channel (e.g. `#revision-requests`).
- Get each channel's ID: open channel → click name → bottom of "About" tab (starts with `C`).
- Each reviewer's member ID: their profile → ⋮ → Copy member ID (starts with `U`).

## 2. Gemini key
Google AI Studio → Get API key.

## 3. Deploy to Vercel
1. Push this folder to a new GitHub repo → Vercel → Add New Project → import it.
2. Settings → Environment Variables, add:

| Name | Value |
|---|---|
| `SLACK_BOT_TOKEN` | `xoxb-...` (step 4) |
| `SLACK_SIGNING_SECRET` | from Slack app → Basic Information |
| `SOURCE_CHANNEL_ID` | channel where reviewers post their Looms |
| `RESULT_CHANNEL_ID` | new results channel |
| `REVIEWER_USER_IDS` | reviewers' member IDs, comma-separated (e.g. `U01AAAAAAAA,U02BBBBBBBB`). Older setups with `BUKUNMI_USER_ID` still work if this is not set |
| `GEMINI_API_KEY` | your key |
| `AI_CLIPS_GROUP_ID` | AI clips user group ID (starts with `S`), tagged in each result; optional |
| `ALERT_USER_IDS` | up to 8 comma-separated member IDs who get the bot's alerts in one group DM (one ID = a normal DM): a Loom that needs a recheck, a reviewer's Loom that was skipped, and ⚠️ processing errors |
| `ADMIN_USER_ID` | member ID (starts with `U`) that gets the alerts if `ALERT_USER_IDS` isn't set or the group DM fails |
| `GEMINI_MODEL` | optional, default `gemini-2.5-flash` |

3. Deploy. Your endpoint is `https://<project>.vercel.app/api/slack`.

## 4. Slack app (api.slack.com/apps → Create New App → From scratch)
1. **OAuth & Permissions → Bot Token Scopes:** `channels:history`, `chat:write`, `users:read` (reviewer names in the header), `im:write` (1-on-1 alert DMs), `mpim:write` (the `ALERT_USER_IDS` group DM), `groups:history` (only if the source channel is private).
   If you add a scope later, click **Reinstall to Workspace** for it to take effect.
2. **Install to Workspace** → copy the Bot User OAuth Token (`xoxb-...`) into Vercel → redeploy.
3. **Event Subscriptions** → On → Request URL: `https://<project>.vercel.app/api/slack` (should show Verified).
   Subscribe to bot events: `message.channels` (+ `message.groups` if private). Save.
4. In Slack, `/invite @YourBot` in **both** channels.

## Test
Have a reviewer (or add your own ID to `REVIEWER_USER_IDS`) post a public Loom link in the source channel. Results appear in ~30s–2min depending on video length.

## Notes
- Loom videos must be viewable by link (not workspace-only / password-protected).
- Video download + transcript use Loom's unofficial web endpoints; if Loom changes them, the bot posts a ⚠️ error in the results channel.
- If a Loom has no video yet, the bot tries again every 60s, up to 5 times. After that it uses the transcript alone, or posts the ⚠️ error if there is no transcript either. A private or deleted Loom therefore takes about 5 minutes to report.
- Loom can take hours to make an MP4. Until then it only offers a streaming playlist, so the bot downloads the pieces and joins them with `ffmpeg-static` (bundled through `includeFiles` in `vercel.json`). Logs show `[video] source: mp4`, `raw` or `joined-playlist`.
- `vercel.json` sets `maxDuration` to 800s (Vercel Pro with Fluid compute).
- Adding a reviewer: add their ID to `REVIEWER_USER_IDS` in Vercel and redeploy. If the header shows "Reviewer" instead of a name, the app is missing the `users:read` scope (add it, then reinstall the app).

## Local CLI
Copy `.env.example` to `.env` and fill it in, then:
- `npm run review -- <loom-url>`: review a Loom in the terminal (no Slack).
- `npm run review -- <loom-url> --debug`: step-by-step timing and raw errors.
- `npm run review -- --repost <slack-thread-link> [--dry-run] [--force]`: re-run the bot for a thread's latest reviewer Loom; `--dry-run` prints the message instead of posting, `--force` posts even without AI requests.

Results are only posted when there are AI Clips Team requests. Other Looms are logged as `[skip]`. If the video failed and the transcript alone shows no AI requests, the bot waits 3 minutes and tries the video once more. If that fails too, it logs `[skip-unverified]` and sends an alert with the `--repost` command to recheck that thread.

Looms posted with an attached file (`file_share`) are reviewed like normal messages. If a reviewer's Loom arrives in another message type the bot doesn't review (for example `thread_broadcast`, a reply also sent to the channel, or an edit that adds a Loom link), it logs `[ignored-loom]` and sends an alert with the `--repost` command. Test it with `node scripts/review.js --simulate-ignored`.

Alerts go to the `ALERT_USER_IDS` group DM, or to `ADMIN_USER_ID` if that isn't set or fails. ⚠️ processing errors go there too, and still to the results channel. Send a test alert with `node scripts/review.js --test-alert`.

- `node scripts/cleanup-no-ai.js [--since YYYY-MM-DD] [--skip-unverified]`: list the bot's past reports with no AI Clips Team section (default since 2026-12-03). It deletes nothing unless you add `--delete`; reports with replies from people are always kept, and `--skip-unverified` leaves out reports whose video failed.
