# A4: Slack bot token reads

**Answer: yes**, for an internal (not distributed) app. Read 2026-12-24.

<https://docs.slack.dev/reference/methods/conversations.history>

- Bot token scopes: `channels:history`, `groups:history`, `im:history`, `mpim:history`. No user
  token. A bot token reaches "Any conversation the relevant bot is a member of."
- So: DMs **to the bot**, and public and private channels it was invited to. Not Lucas's DMs with
  other people.
- Rate limit: "Tier 3: 50+ per minute". Unlisted apps (installed outside their own org, not in the
  Marketplace) get "Tier 1 instead of Tier 3, allowing 1 request per minute" and `limit` 15.
  "Installs from before May 29, 2025, internal apps, and Marketplace-approved apps keep Tier 3 and
  a maximum `limit` of 999."

<https://docs.slack.dev/app-management/distribution>: "Internal apps are installed in their own org
[...] An undistributed app is always internal".

## Socket Mode or polling

**Plain Web API polling.** `conversations.history` takes the bot token. Socket Mode adds an `xapp-`
app token and only changes how events are delivered
(<https://docs.slack.dev/apis/events-api/using-socket-mode>). It was the fallback for a throttled
read, and the read is not throttled.

- `slack-app-token` is not needed. C0-C can drop it from `secretNames` (contracts, R5-25).
- Condition: create the app inside the work workspace and never turn on distribution.
- Not established: whether that workspace's admin allows installing it.
