# Memory (claude-mem failover)

Keeps [claude-mem](https://github.com/thedotmack/claude-mem) recording when its
observer provider runs out of allowance, by switching it to another provider the
user has already configured and switching back when the first one resets.

Ninebrains does not own claude-mem. This slice reads three files in
`~/.claude-mem` and, with the user's permission, writes **one key** in one of
them. Everything else about that directory is left alone.

## Why it exists

claude-mem's observer stops on a provider quota and stays stopped. The user's
whole session goes unrecorded, and the only signal is a line in a session-start
banner. Two failures seen in the wild while building this:

1. Claude's seven-day allowance ran out; memory capture stopped for hours.
2. Gemini was configured with `gemini-2.5-flash-lite`, which Google **retired**.
   The 404 was classified as `quota_exhausted` and written to
   `quota-cooldown.json`, where it sat for three days keeping a perfectly healthy
   provider off the chain. Nothing expires that file.

## Layout

| Path | What |
|---|---|
| `api/claude-mem.ts` | Lenient zod schemas for claude-mem's three files, the provider chain, credential detection. Portable: no Node types (see `EnvLike`) |
| `api/failover.ts` | The whole policy as pure functions: `isExhausted`, `availableProviders`, `decide`, `observe`, `applied`, and the anti-flap rule `shouldReturnToPreferred` |
| `contributions/settings.ts` | `ninebrains.memory`: the consent answer and the provider to return to |
| `node/claude-mem-store.ts` | Locating the data dir, best-effort reads, and the two narrow writes |
| `node/failover-service.ts` | The poll loop. Reads, asks the policy, applies at most one change |

`src/main/host/ninebrains/memory-failover.ts` hosts it: the consent dialog, the
notification, and a cached settings snapshot so the loop can stay synchronous.

## The policy

Chain order is `claude → gemini → openrouter`. A provider is a candidate when it
has credentials **and** is not currently exhausted.

A provider counts as exhausted from either of two sources, which answer different
questions:

- `observer-health.json`'s `quotaCooldown.until > now` — claude-mem's own
  estimate of when that provider is worth trying again.
- a row in `quota-cooldown.json` newer than `RECENT_EXHAUSTION_MS` (6 h). That
  file has no expiry of its own; failure 2 above is why an unbounded read of it
  is actively harmful.

**Coming back** is deliberately reluctant. A cooldown can clear and re-arm on the
next observation, and flapping the config costs dropped observations while
sitting on a fallback only costs a cheaper model. So the preferred provider must
look clear continuously for `RETURN_DWELL_MS` (5 min), and there is a budget of
`MAX_RETURNS_PER_WINDOW` (3) returns per hour. Both live in `api/failover.ts`.

## Two writes

1. `CLAUDE_MEM_PROVIDER` in `settings.json` — the failover itself.
2. `quotaCooldown` in `observer-health.json`, cleared **only** when it names the
   provider we just left.

The second is about honesty, not unblocking. `quotaCooldown` drives claude-mem's
session-start banner (`loe()` feeds `lae()`, which builds the red "claude-mem
can't save memories right now" string); it does not gate observation, and a live
worker records fine with a cooldown armed for a provider it is no longer using.
Left set, the user is warned that memory is down while it is recording on the
new provider.

Both writes are atomic (temp file plus rename), preserve the file's mode, and
preserve every key and its order — an unknown setting from a newer claude-mem
comes back out byte-identical. The settings write is a compare-and-set against
the provider the decision was based on, so a user editing by hand at the same
moment wins.

## Consent

Ninebrains asks once, the first time it sees claude-mem installed, through a
native dialog in main. The answer is stored in `ninebrains.memory.manageProvider`
and never asked again; `denied` is remembered as firmly as `allowed`. Until the
answer is `allowed`, this slice reads and writes nothing.

The provider the user was already on at that moment becomes "home", so a return
restores their actual choice rather than assuming Claude.

## Lifetime, and what this does not cover

The watcher lives and dies with the app. claude-mem's worker outlives the
window, so a provider that runs out while Ninebrains is closed stays that way
until the next launch. That was a deliberate trade: it covers the case that
matters — a provider dying mid-session while you are running agents — without
installing a background agent that can outlive an uninstall.

Also not covered: a **retired model**. claude-mem validates
`CLAUDE_MEM_GEMINI_MODEL` against its own allowlist and silently substitutes a
default on a miss, so a bad model degrades rather than fails, and the failover
has nothing to act on.

## Tests

```bash
pnpm --dir apps/emdash-desktop exec vitest run --project node src/core/features/memory
```

`api/failover.test.ts` covers the policy, including the full failover → hold →
return loop and the stale-cooldown regression. `node/*.test.ts` cover the file
handling against real temp directories, including the compare-and-set, mode
preservation, and the cooldown clear without which a switch is inert.
