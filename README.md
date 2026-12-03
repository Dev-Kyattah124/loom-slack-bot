# Loom → Gemini → Slack bot

When Bukunmi posts a Loom link in the source channel, the bot downloads the video and transcript, Gemini lists his requests, and the result is posted to the results channel.

## 1. Slack channels
- Create the results channel (e.g. `#bukunmi-requests`).
- Get each channel's ID: open channel → click name → bottom of "About" tab (starts with `C`).
- Bukunmi's member ID: his profile → ⋮ → Copy member ID (starts with `U`).

## 2. Gemini key
Google AI Studio → Get API key.

## 3. Deploy to Vercel
1. Push this folder to a new GitHub repo → Vercel → Add New Project → import it.
2. Settings → Environment Variables, add:

| Name | Value |
|---|---|
| `SLACK_BOT_TOKEN` | `xoxb-...` (step 4) |
| `SLACK_SIGNING_SECRET` | from Slack app → Basic Information |
| `SOURCE_CHANNEL_ID` | channel where Bukunmi posts |
| `RESULT_CHANNEL_ID` | new results channel |
| `BUKUNMI_USER_ID` | Bukunmi's member ID |
| `GEMINI_API_KEY` | your key |
| `AI_CLIPS_GROUP_ID` | AI clips user group ID (starts with `S`), tagged in each result; optional |
| `GEMINI_MODEL` | optional, default `gemini-2.5-flash` |

3. Deploy. Your endpoint is `https://<project>.vercel.app/api/slack`.

## 4. Slack app (api.slack.com/apps → Create New App → From scratch)
1. **OAuth & Permissions → Bot Token Scopes:** `channels:history`, `chat:write`, `groups:history` (only if the source channel is private).
2. **Install to Workspace** → copy the Bot User OAuth Token (`xoxb-...`) into Vercel → redeploy.
3. **Event Subscriptions** → On → Request URL: `https://<project>.vercel.app/api/slack` (should show Verified).
   Subscribe to bot events: `message.channels` (+ `message.groups` if private). Save.
4. In Slack, `/invite @YourBot` in **both** channels.

## Test
Have Bukunmi (or temporarily set `BUKUNMI_USER_ID` to your own ID) post a public Loom link in the source channel. Results appear in ~30s–2min depending on video length.

## Notes
- Loom videos must be viewable by link (not workspace-only / password-protected).
- Video download + transcript use Loom's unofficial web endpoints; if Loom changes them, the bot posts a ⚠️ error in the results channel.
- Vercel Hobby with Fluid compute allows up to 300s per run — fine for typical Looms (under ~20 min).
