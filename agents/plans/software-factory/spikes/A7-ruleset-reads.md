# A7: reading rulesets (for held K-04)

**Answer: partial.** Read 2026-12-24.

- `GET /repos/{o}/{r}/rules/branches/{b}` with a fine-grained PAT: **yes**. It is listed under
  **Metadata** read, which every fine-grained PAT has; Contents read is not needed.
  <https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens>
- Bypass actors: **not with a read permission.**
  <https://docs.github.com/en/rest/repos/rules#get-a-repository-ruleset>: "the bypass_actors
  property is only returned if the user making the API request has write access to the ruleset".
  Ruleset writes need **Administration write** (same permissions page), so A7's "Administration
  read" premise is wrong.

**Fallback (design):** K-04 stays held. The builder PAT must never get Administration, so
`landing.status` cannot claim "no bypass actors"; drop "ruleset found" or report only the rules
that apply to the branch. Not tested: the exact response for a token without write access.
