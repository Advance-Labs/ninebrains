# A13: live collaborator permission with a fine-grained PAT

**Answer: yes**, from docs. Read 2026-12-24.

- `GET /repos/{owner}/{repo}/collaborators/{username}/permission` is listed under **Metadata** read
  with no additional permission:
  <https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens>
- <https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user>:
  `permission` is one of `admin`, `write`, `read`, `none` (maintain maps to `write`). An org owner's
  effective permission is `admin`.

J-03 should require `permission == "admin"` and treat any non-200 as not a maintainer. Not tested
with the builder PAT itself (it does not exist yet). Fallback if it 403s: the design's A13 row
(repo owner hard-coded as the only maintainer).
