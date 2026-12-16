# M: phone client (held)

**Do not start.** It opens a new way into a machine that can run any command, so it needs the
desktop build working (R-02), the user's approval, and a new SEC entry in `docs/THREAT-MODEL.md`.

| Job | Scope |
|---|---|
| M-01 | Threat model and SEC entry: pairing, tokens, origins, rate limits, revocation |
| M-02 | WebSocket transport for `@emdash/wire`, tested in a browser |
| M-03 | Loopback gateway in the workspace server: off by default, pairing, hashed device tokens, allowlisted procedures only |
| M-04 | `apps/mobile` web app: task list, live terminal with a key bar, chat through `@emdash/chat-ui`, permission answers |
| M-05 | Desktop screen to pair, list and revoke devices, and set up `tailscale serve` |
| M-06 | Optional notifications that carry no task content |

The app watches by default and takes control only when the user taps to type. A native app can wrap
the web app later if notifications or background use require it.
