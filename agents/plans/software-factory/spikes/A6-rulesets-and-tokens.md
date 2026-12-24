# A6: rulesets, approvals and narrowed tokens

**Answer: partial.** Read 2026-12-24. Sources:

- R: <https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets>
- A: <https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/approving-a-pull-request-with-required-reviews>
- T: <https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app>

| Question                                                                   | Answer                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ruleset requires Code Owners review with 0 other approvals?                | **Partial.** R allows 0 to 10 approvals and states the Code Owners rule separately: content with a code owner "must be approved by that code owner". No page read describes the combination. The design uses 1 approval, so nothing depends on it |
| Does the author's own approval count?                                      | **No.** A: "Pull request authors cannot approve their own pull requests."                                                                                                                                                                         |
| Do installation tokens accept narrowed `permissions` and `repositories`?   | **Yes.** T: both body parameters; the token "cannot be granted permissions that the app was not granted"                                                                                                                                          |
| 1 required approval + dismiss stale stops a PAT holder merging its own PR? | **Yes, from docs.** It cannot approve its own PR, and a later push dismisses Lucas's approval. F22 still tests it live                                                                                                                            |
| Does "Update branch" dismiss an approval?                                  | **Yes, it dismisses.** Quote below                                                                                                                                                                                                                |

R: "If the diff changes from this state (for example, because a contributor pushes new changes to
the pull request branch or clicks **Update branch**, or because a related pull request is merged
into the target branch), the approving review is dismissed as stale". Also: "approving reviews will
be dismissed as stale if the merge base introduces new changes after the review was submitted."

## Changes

- **U-1 step 7: leave "require branches to be up to date" off.**
- Even with it off, R says merging a related PR can dismiss another PR's approval if its diff
  changes. Expect some re-approvals in a batch of ~50 PRs.
- The rule that stops the merge is the approval from someone other than the author. `nb-bot` can
  still approve PRs it did not author; Code Owners (`* @zordhalo`) is what makes that not count.
