# N: phone gateway, connection roles, pairing and push

Stage C. Replaces shared-host lane M-01..M-03 and M-06. Its rules carry over: off by default, own SEC
entry, procedure allowlist, watch-only.

**Owns:** `packages/wire/src/api/transports/websocket*` _(new)_,
`apps/workspace-server/src/factory/gateway/` _(new)_,
`apps/workspace-server/src/commands/authorize-desktop.ts`, `apps/workspace-server/package.json` (the
`ws` dependency only, R5-24), `packages/core/package.json` (the `web-push` and `@simplewebauthn/server`
dependencies only; R4-24: each declared in the package that imports it), `packages/core/src/runtimes/factory/node/{devices,push,auth}/` _(new)_,
`apps/emdash-desktop/src/core/features/machines/node/factory-identity/` _(new: desktop key and the
one desktop factory client)_; appends to
`docs/THREAT-MODEL.md` after H-01. Config keys are C0-C's; N only reads them. **Heavy:** yes
(N-02..N-05). **Depends on:** H-01 (N-01), C0-C (N-02), E-01 (N-04), E-02 (N-05). **Tier:** critical.

**N-01 Threat model.** SEC-50, SEC-51, SEC-52 per [design §Security](../00-design.md#security):
attacker on the tailnet; agent on the host (uid `dev`) reaching the socket, **sniffing loopback**,
or **squatting the gateway port**; stolen phone (locked and unlocked);
stolen device token; replayed verdict; payload swapped under a shown title; malicious web page in the
phone's browser (CSRF, DNS rebinding); a malicious service worker left on the origin; XSS through
escalation text; SSRF through a push subscription; compromised push service; synced passkeys on
other Apple devices. Each with its requirement and the test that will prove it. Record both SEC-51
residual risks: a compromised host can show one payload and ask for another's signature, and
**pairing assumes the host is not compromised at pair time** (it serves the pairing page and can pin
its own key, R5-14); the MAC and fingerprint stop only attackers that do not serve the PWA.

**N-02 WebSocket transport.** `websocketTransport` for `@emdash/wire`, written against the **native
`WebSocket` interface** only (browsers, Electron, Node 24's global `WebSocket` client), so
`packages/wire` takes no dependency (R5-24). The server side in `apps/workspace-server` uses
**`ws@8.21.0`** (MIT; already in `pnpm-lock.yaml` transitively, now a direct dependency of
`apps/workspace-server` only; record the reason and license in the PR). Built above the existing
`streamTransport`/`reconnecting` pieces. Binary-safe framing, 1 MiB message cap, ping/pong, clean
close. Tests in Node and in the browser project. Lockfile order: C0-A → N-02 → N-04 → N-05 → M-01
(each rebases and regenerates `pnpm-lock.yaml`; H-03 changes no package file).

**N-03 Gateway.** In the factory process (uid `nbfactory`), enabled only by config (absent = no
listener). If S0-b confirms `tailscale serve` can proxy to a Unix socket (A10), it listens on
`/run/ninebrains-factory/gateway.sock` (owner `nbfactory`, mode 0600 in a 0700 dir; only
`tailscaled` as root connects) and `dev` cannot reach it at all (R4-8). Otherwise it binds
**`127.0.0.1:844`, a privileged port** the factory unit may bind through
`AmbientCapabilities=CAP_NET_BIND_SERVICE` (O-01) and `dev` cannot, whether the factory is running or
not (decision R2-8). One HTTP server:

- Serves the built `apps/mobile` files with exactly this CSP: `default-src 'none'; script-src 'self';
style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self';
base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, plus `X-Content-Type-Options:
nosniff`. Upgrades `/wire` to WebSocket. The host name serves nothing else (it is the approval
  UI's origin).
- **Service worker pin.** The SW file name carries its content hash (`sw.<hash>.js`); the page checks
  `registration.active.scriptURL` against the expected name and unregisters anything else. Any
  request for an unknown `sw*.js` gets 404 with `Clear-Site-Data: "storage"`.
- Checks exact `Host` (the configured `<host>.<tailnet>.ts.net`) and exact `Origin` (`https://` +
  that host) on every request and upgrade (S0-b confirms `tailscale serve` passes both, A10; if not,
  pin the forwarded header it sets). These stop browsers, not local non-browser clients: the
  device token is the control against those. No token in the URL or headers: the server sends the
  challenge frame, then the first client frame must be `auth.hello` within 5 s (C0-C's rule). Hash
  lookup with constant-time compare; per-device and per-IP rate limits; revoked devices refused and
  their open sockets closed immediately.
- Wraps the factory controller with a per-role allowlist: exactly the `phone` and `desktop` rows in
  [contracts §3.6](../01-contracts.md#36-wire-contract-factorycontract-c0-c). The desktop connects
  here too, over the tailnet (R3-1). Nothing else, no catalog, sessions, transcripts or terminals in
  v1. Everything else returns `forbidden`.
- `devices.register` is the only unauthenticated Wire call and needs a valid phone pairing code
  **hash**; the device it creates is inert until `devices.activate`.
- `POST /push-ack` (R4-29) is the only other route: body `{deviceToken, ref}`, same Host/Origin
  checks, token hash lookup, `ref` must be the device's latest test push; sets `lastTestPushAckAt`
  and nothing else; rate-limited per device.
- Every phone read except `heartbeat` and `fleet.counts` needs the connection's UV session
  (`auth.uv`, 15 minutes, refreshed by a valid answer; R3-8).
- `devices.setPushSubscription` accepts only `https:` endpoints whose host matches
  `PUSH_ENDPOINT_HOSTS`.
- Prints the `tailscale serve` line for the socket or the port; never runs it.

**N-04 Pairing, roles and verdicts.** `devices/`, `auth/` and `factory-identity/`:

- **Desktop identity.** `factory-identity/` generates an Ed25519 key in safeStorage. Its public key
  reaches the host only through `host.env` or `authorize-desktop` (`admin` with sudo); there is no
  desktop pairing over Wire. Desktop main signs `auth.hello` over the server's connection nonce and
  `apiVersion` and `epoch` (`{op: 'hello', connNonce, epoch}`); the connection is then role
  `desktop` (no per-request signing, R3-1). The desktop factory client connects to the gateway URL
  set in Machines (`factoryHostSettingsSchema.gatewayUrl`), sends `Origin: https://<host>` like a
  browser (R4-28), refuses any other host name, and is the only desktop path to the factory (E-03, J-05, V-02 and
  V-05 call through it). For `monitor.configure`, `hostCaps.set`, `factory.resume`,
  `devices.createPhonePairing`, `devices.activate` and `devices.revoke` it calls only after local presence
  (`systemPreferences.promptTouchID` on macOS; a typed confirmation elsewhere). Routine answers and
  publishes need no presence.
- **Phone pairing anchored on the desktop** ([contracts §3.4](../01-contracts.md#34-devices-pairing-and-push-c0-c)):
  the desktop generates the code, sends only its hash, and shows the QR. The phone registers with
  `@simplewebauthn/server` (MIT), `attestation: 'none'`, `userVerification: 'required'`, RP ID pinned
  in config, challenge `sha256("nb-pair:" + code)`. The phone sends `phoneRegistrationSchema`: the
  code **hash** (lookup id), the attestation, a label and `mac = HMAC-SHA256(code, credentialId ||
publicKeyCose)` (R4-1). Record `backupEligible`/`backupState`. Device token = 32 random bytes
  returned once, **inert** until activated. A second registration for the same hash voids the
  pairing, revokes both devices and tells the desktop. The host relays the registration on
  `devices.pending`; the desktop checks challenge, origin and MAC, shows `keyFingerprint`, and after
  Lucas confirms the match with presence pins the key and calls `devices.activate`.
- **Verifying phone assertions** is a shared helper in `auth/` that checks `rpIdHash`, client-data
  `type` and `origin`, the UV flag, the challenge and the `revision` in the binding. It is used
  twice: by the host on
  `escalations.answer`, `auth.uv` and phone `factory.pause` (UV set, nonce from `escalations.open`
  unused, unexpired, same device and request, consumed in the answer transaction; counter rule:
  compare only when either value is non-zero; `maxDestructivePhoneAnswersPerHour`), and by the
  desktop bridge (E-03) against its pinned keys before acting on a verdict.
- Role checks: a phone or desktop may only call its rows and pick choices whose `roles` include it;
  only the publishing producer may settle or retract. Every answer, pairing, revocation and
  configuration change is appended to the audit log with deviceId and bindingHash.
- `authorize-desktop <pubkey>` command: validates the key, stores it as a desktop device, audits it.

**N-05 Push.** `push/` on **`web-push`** (MPL-2.0, unmodified; decision R2-18): VAPID key pair
generated on first start and kept in the secret store (`vapid-private.jwk`), JWT `sub` from config.
TTL 1 h, urgency `normal` (there is no `critical`). A send failure increments
`push.consecutiveFailures` (degraded: banner and digest line, never `/fail`). Validate every payload
with `pushPayloadSchema` before encrypting. Drop subscriptions that return 404/410 and count them.
`monitor.status.push` reports active subscriptions, last success, pushes today and this week. A
weekly `test` push that the phone shows as a **visible** notification ("Ninebrains: weekly check")
and acknowledges on show with `POST /push-ack`; WebKit can revoke subscriptions that receive silent
pushes. Zero active subscriptions while phone devices exist for 24 h, or no ack within 24 h, is
E-06's push-broken **liveness** check (R4-22). ntfy deferred.

**Done when:**

- No listener unless configured (test). Wrong Origin, wrong Host, no first frame in 5 s, missing or
  revoked token, a `dev`-uid client with forged Host/Origin, non-allowlisted procedure (`files.read`,
  `terminals.write`, `catalog.read`), a read without a UV session, a `dev` bind of port 844, an
  unknown SW path, and a non-allowlisted push endpoint are refused (F12).
- A desktop hello signed for another connection nonce is refused; the workspace server has no
  factory route; a `dev` process capturing loopback sees only TLS-free bytes it cannot reach (the
  gateway's socket is owned by `nbfactory`); as `dev`, `tcpdump -i lo` fails with `EPERM` (F12).
- A `dev` process cannot connect to the factory's status socket or the gateway socket (F12).
- Pairing code reuse and expiry refused; token stored only as a hash (inspect the DB in the test); a
  registration over a challenge not derived from the desktop's code is not pinned by the desktop; a
  relay holding only the code hash (and not serving the PWA) cannot build a registration the desktop
  pins (MAC; a compromised host serving the PWA is out of scope, R5-14); a second
  registration voids the pairing; an unactivated token is refused for every call.
- `POST /push-ack` with a wrong token or an old `ref` changes nothing.
- Verdicts with a wrong challenge, reused or foreign nonce, a nonce past its own `expiresAt` while
  the request is still open (`verdictBindingSchema.expiresAt` = the nonce's), missing UV, a
  desktop-only choice, or a counter that went down from non-zero are refused; a valid one with `signCount` 0 on both sides
  passes and resolves exactly one request (virtual authenticator).
- Push payload with an extra key is refused (F11); subscription health and the visible weekly test
  push are reported.
