# Release jobs that read secrets (U-1 step 9b)

Read from `.github/` at `63323e647`. Two jobs, both in `release.yml`:

| Job                                          | Secrets                                                                                                                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jobs.build` (matrix: macOS, Windows, Linux) | `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, `CSC_LINK`, `CSC_KEY_PASSWORD`, `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` |
| `jobs.release` ("Upload to draft release")   | `NINEBRAINS_UPDATE_SIGNING_KEY`                                                                                                                                                                                     |

No other job or action reads `secrets.*`: not `preflight`, `e2e` or `attest`, not
`release-workspace-server.yml`, and no `secrets: inherit` anywhere.

## Lines to add

```yaml
build:
  name: Build ${{ matrix.platform }}
  environment: release
```

```yaml
release:
  name: Upload to draft release
  environment: release
```

## Before applying

- **Conflict:** `release.yml` allows dispatch from `release/**`, but U-1 step 9b limits the
  environment to `main` and tags, so a `release/**` run would be rejected at `build`. Either add
  `release/**` to the environment's deployment branches (safe only once step 8's ruleset protects
  it) or release from `main` only.
- Expect to approve twice per run: once for `build`, again when `release` starts later.
- The `CSC_LINK != ''` checks are inside `build`, so they keep working.
- Delete the repository-level copies of the secrets. An environment protects nothing while the repo
  secret still exists.
