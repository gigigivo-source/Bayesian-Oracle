# Oracle statistics route integration sample

This is a deterministic, mocked integration trace from
`src/app/api/stats/[...slug]/route.test.ts`. The route, source adapters, and
Universal Ask orchestrator run normally; every outbound `fetch` is intercepted.
API-Football returns the fixture below, and every other provider receives a
mocked 404. No provider data or credentials are used.

## Request

```http
GET /api/stats/eng.1/apif:88001?home=Arsenal&away=Chelsea&date=2026-08-21T19%3A00%3A00Z&state=post
```

## Mocked provider payload

```json
{
  "response": [
    {
      "team": { "name": "Arsenal" },
      "statistics": [
        { "type": "Expected Goals (xG)", "value": "1.42" },
        { "type": "Expected Goals Against (xGA)", "value": "0.91" },
        { "type": "Goals", "value": "2" },
        { "type": "Corner Kicks", "value": "6" }
      ]
    },
    {
      "team": { "name": "Chelsea" },
      "statistics": [
        { "type": "Expected Goals (xG)", "value": "0.87" },
        { "type": "Expected Goals Against (xGA)", "value": "1.42" },
        { "type": "Goals", "value": "1" },
        { "type": "Corner Kicks", "value": "3" }
      ]
    }
  ]
}
```

## Response excerpt

```text
HTTP 200
cacheKey: stats:eng.1:apif:88001:post
fromCache: false
stats.home: xg=1.42, xga=0.91, goals=2, corners=6
stats.away: xg=0.87, xga=1.42, goals=1, corners=3
stats.metadata.source: API-Football
lifecycle.team_xG.status: observed
lifecycle.raw_corner_count.status: observed
requestedFields: team_xG, team_xGA, goals_scored, goals_conceded,
                 corner_average_per_game, raw_corner_count
version: 2
initialDeadlineExpired: false
```

Repeating the same request returns `fromCache: true` and does not invoke the
mocked network boundary again. The route integration test asserts this cache
replay and the lifecycle values. Service-level regression tests cover canonical
identity, all-source priority ordering, first-wins compatibility merge,
non-canonical legacy fields, and fixture-state availability.
