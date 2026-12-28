# M: phone PWA

Stage C. Replaces shared-host lane M-04. Watch and answer only; no terminals, transcripts or merges
in v1.

**Owns:** `apps/mobile/` _(new)_. **Heavy:** yes (build). **Depends on:** C0-C (uses
`createInMemoryFactoryRuntime()` over a memory transport until N lands); M-02 also on N-04 (the
shared assertion verifier and pairing) and E-01 (real escalation store) (R5-25). **Tier:** critical for M-02,
standard for the rest.

Stack: Vite, React 19, `@emdash/ui`, `@emdash/theme` CSS, `@emdash/wire` with N's WebSocket
transport, `@emdash/core` factory `api/` for schemas and the async `bindingHash`,
`verdictChallenge` and `keyFingerprint` (Web Crypto, R4-23). The phone never runs `deriveFleetGroup`;
it shows the host's result. No new UI
kit, no state library beyond what `packages/ui` uses. Follow `agents/conventions/ui-kit.md`. Markdown
renders through a renderer configured with **no raw HTML, no images, and links shown as text** (or
inert with the URL visible); no `dangerouslySetInnerHTML` anywhere (lint rule in the project). The
build must work under N-03's CSP (no inline script or style).

**M-01 Scaffold.** Nx project with `build`, `typecheck`, `lint`, `test` targets; web manifest
(standalone, icons); service worker named `sw.<hash>.js` (N-03 pins it) that caches the app shell
(so the offline banner renders when the host is down) and handles `push`: "Ninebrains: N item(s) need
you", "Ninebrains: digest ready", or for `test` the **visible** "Ninebrains: weekly check", then
`POST /push-ack` with `{deviceToken, ref}` once shown (a plain `fetch` from the service worker, not
a Wire connection; R4-29; silent pushes get iOS subscriptions revoked); tag-collapsed, no other
text; and `notificationclick` (focus or open `/needs-you`). Pairing screen: reads the code from the
URL **fragment** (`#code=…`, never sent to the server or logged), clears it with
`history.replaceState`, registers WebAuthn with the challenge `sha256("nb-pair:" + code)`, and calls
`devices.register` with the code **hash**, never the code, plus `mac = HMAC-SHA256(code,
credentialId || publicKeyCose)` (R4-1). It then shows the six-digit `keyFingerprint` in large type
with "Check the Mac shows the same number", and waits until the desktop activates the device. It
stores the device token in IndexedDB, answers the server's challenge frame with `auth.hello`,
subscribes to push, and resubscribes if the host's `applicationServerKey` changed.

**M-02 Needs you.** List of open and answered escalations, oldest first, live. Detail renders the
`bound` payload itself (tool name and canonical input; draft target and text; repo, PR number and
head SHA), the host-written `body`, then `untrustedText` (and digest `quote`s) as plain text in a
visibly distinct container (R5-20), the choices and the recommended one. No `host` push ever arrives;
`host` escalations appear in the inbox only.
Every read except `heartbeat` and `fleet.counts` needs a UV session (`auth.uv`, 15 minutes, R3-8):
the app opens on the counts and asks for Face ID before showing lists. Opening costs one Face ID and
each answer its own assertion; a valid answer refreshes the session. The `tool` payload shows the **full** canonical `inputJson`;
if it cannot be shown in full on the screen (for example a long Bash command), destructive allow-once
is disabled with "open on the Mac". Draft text shows its links and @-mentions flagged.
Answering: call `escalations.open` for the nonce, **recompute `bindingHash(bound)` and refuse with a
visible error if it differs from the escalation's `bindingHash`**, build the binding, run
`navigator.credentials.get` with UV required, then `answer`. After answering show "Recorded, waiting
for the desktop" until the request settles, then "Applied", "Expired before it reached the desktop"
or "Changed before it applied". Destructive choices say so in the button. An answered-elsewhere
request shows "answered on <device>". Every escalation has **Later**. No "always allow", no bulk
approve, no merge.

**M-03 Fleet, digest, status, Pause.** Four groups from `fleet.rows` as the host derived them (with
the host's clock and escalations, so a request answered here leaves Needs you while the desktop
sleeps); rows show name, activity, time in state, PR/CI chip, tier, diff size, `no_signal` badge. Digest list (draft escalations
with Send and Discard, proposals, overnight activity). A row whose request was answered here shows
Working, "waiting for the desktop" until the desktop settles it. Monitor status per source, push health, "reboot required". Banners
by time since the last frame on the socket (local monotonic clock, never `hostTime`): socket cannot
connect → "Can't reach nb-host: is Tailscale on?"; connected but no heartbeat for 90 s → "Host
offline". A **Pause factory** button (assertion-signed `factory.pause`); no resume on the phone.

**Done when:**

- Build output under 500 KB gzipped.
- Browser tests at 390 px: pairing with a virtual authenticator (code in the fragment, gone from
  the URL after load), counts only before UV, answering one request, refusing a second answer, "waiting for the desktop" then "applied", offline banner from the cached shell,
  `no_signal` rows, Pause.
- XSS fixture: an escalation body and a draft text containing `<script>`, `<img src=x onerror=...>`,
  a `javascript:` link and a remote image URL render as text, nothing executes, no network request
  leaves for the image (F20).
- A bound payload whose hash does not match makes the phone refuse to call `credentials.get`; an
  `inputJson` longer than the screen disables destructive allow-once (F20).
- A desktop-only choice (`stop`) is never offered on the phone.
- Pairing never sends the code (request spy); the fingerprint shown equals the desktop's for the
  same key (shared golden vector).
- The service worker test asserts the notification text is one of the fixed strings for any payload
  and that `test` shows a visible notification before acking.
- Screenshots at 390 px for each screen in the PR.

Deferred (R1-20): M-04 read-only session view.
