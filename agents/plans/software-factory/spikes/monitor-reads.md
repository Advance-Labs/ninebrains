# Monitor reads with an App installation token (replaces A5)

**Answer: partial.** Read 2026-12-24.

## Repo events: yes

`GET /repos/{owner}/{repo}/events` is in the list of endpoints available to installation tokens:
<https://docs.github.com/en/rest/authentication/endpoints-available-for-github-app-installation-access-tokens>

Limits from <https://docs.github.com/en/rest/activity/events>, which matter to P:

- "event latency can be anywhere from 30s to 6h". It is not a real-time feed.
- At most 300 events, none older than 30 days.
- Obey `X-Poll-Interval` (60 s in the docs' example).

## GraphQL `search(type: ISSUE, query: "involves:<login>")`: not documented

- Installation tokens work with GraphQL
  (<https://docs.github.com/en/graphql/guides/forming-calls-with-graphql>).
- `involves:` is "author, assignee, mentions, and commenter" for one user
  (<https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests>).
  It does **not** include review requests. Add `review-requested:<login>` if the monitor needs them.
- No page read says how search behaves under an installation token. Expect results only from
  installed repos.
- First job of P: run the query once with a real installation token and compare with a user token.
  Fallback: per-repo `issues` and `pulls` REST lists with ETags.

## Conditional requests

<https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api>

- "Making a conditional request does not count against your primary rate limit if a `304` response
  is returned and the request was made while correctly authorized with an `Authorization` header."
- "Conditional requests for unsafe methods, such as `POST` [...] are not supported". GraphQL is
  `POST`, so **every search poll costs points**. Budget: at least 5,000 points per hour per
  installation
  (<https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api>).
