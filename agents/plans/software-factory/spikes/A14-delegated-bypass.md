# A14: delegated bypass for push protection, Free org, public repo

**Answer: no.** Read 2026-12-24.

- <https://docs.github.com/en/get-started/learning-about-github/about-github-advanced-security>,
  availability table, row "Delegated bypass for push protection": public repository without GitHub
  Secret Protection **No**; with GitHub Secret Protection **Yes**.
- <https://docs.github.com/en/code-security/getting-started/github-security-features>: Secret
  Protection is bought by "organizations on GitHub Team and GitHub Enterprise Cloud".
- Push protection itself is free on public repositories.

## The design's fallback is wrong

C21 and the A14 row assume that bypassing a block needs `nb-bot`'s web session. It does not:

- <https://docs.github.com/en/code-security/concepts/secret-security/push-protection>: "by default,
  anyone with write access to the repository can bypass push protection".
- `POST /repos/{owner}/{repo}/secret-scanning/push-protection-bypasses` creates a bypass
  (<https://docs.github.com/en/rest/secret-scanning/secret-scanning#create-a-push-protection-bypass>):
  "The authenticated user must be the original author of the committed secret."
- The fine-grained permissions page lists that endpoint under **Contents write**, which the builder
  PAT has.

So an agent holding the builder PAT can push, read the placeholder id from the block, create a
bypass and push again. **Push protection is a check against mistakes, not against a lane.** Factory
pushes still have K-02's main-side scan; attended lanes have no enforced secret check. Bypasses
raise an alert and an audit entry.

## Changes

- U-1 step 9: turn on secret scanning and push protection; drop "delegated bypass". Lucas watches
  bypass alerts.
- Design C14/C21: restate as above.
- Not tested: the call with a real fine-grained PAT. Add it to F1.
