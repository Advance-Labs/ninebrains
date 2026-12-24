# I: integration harness and scenarios

**Owns:** `apps/emdash-desktop/tooling/factory-harness/` _(new)_,
`agents/plans/software-factory/STATUS.md` (R edits the F16–F18 rows; Lucas ticks the gate rows).
Fixes found here go back to the owning lane as jobs; I
edits other paths only with the orchestrator's written OK. **Heavy:** yes. One job per stage: I-A, I-B,
I-C, each depending on that stage's jobs.

**Harness** (built in I-A, extended in I-B and I-C). One command that starts, in temp dirs: a desktop
main process with `EMDASH_DB_FILE` and the stage's flags forced on for the test build; from I-C, a
workspace server, the factory process and the triage unit in a container with real `dev`,
`nbfactory` and `nbtriage` uids, started with `--sysctl net.ipv4.ip_unprivileged_port_start=1024`
(asserted, R3-23; 4 GB cap, counts as heavy), and a **TLS proxy standing in for `tailscale serve`**
(R4-28): a test CA trusted by the harness's desktop and browser, a resolver rule mapping a test
`*.ts.net` name to loopback, and `Host`/`Origin` forwarded exactly as S0-b found (A10), so the phone
and the desktop client reach the gateway by its host name and the real Host, Origin and RP ID checks
run; local fake GitHub (REST +
GraphQL), Slack and Linear servers; a local bare repo as the push target (no fake smart-HTTP
server); a fake Claude CLI with scripted runs; a fake clock where rules need one; and a
Playwright browser with a virtual WebAuthn authenticator acting as the phone. Reuse shared-host's
two-client harness rather than writing a new one.

**Scenarios.** Automate the scenarios of
[end-to-end acceptance](../02-execution.md#end-to-end-acceptance) for the stage (column "Stage"), each
as one test file with its own fresh environment. F19 replays the scripted day from a recorded fixture
under the fake clock and counts pushes. Record results in `STATUS.md` (Checked / Not checked / Known
limits). F16–F18 are written as a manual script for R-C.

**Done when:** the stage's scenarios pass on a clean local run under the gate; the scenarios that
need the Playwright browser projects (F9, F12's browser parts, F20) are proven by that local run,
since CI skips those projects; the rest also pass in CI (which retries a failure once; local browser
tests are known to flake under load, issue #94); a scenario that needs a retry gets a follow-up job
for the owning lane; `STATUS.md` lists each scenario with the commit it passed on.
