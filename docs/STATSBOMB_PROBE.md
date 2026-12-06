# Reproducing the StatsBomb engine probe

Run the pinned Aston Villa–Newcastle Open Data replay from the repository root:

```sh
npm run probe:statsbomb
```

The command needs Node's built-in `fetch` and outbound access to the public GitHub API. It does not need provider credentials, a database, or a pre-existing `/tmp` dataset. On the first run it retrieves the Premier League 2015/16 match list plus the target match and the 20 prior event timelines for each team. Git blob SHA-1 values are checked before parsing. Raw timelines are cached outside the repository at `~/.cache/bayesian-oracle/statsbomb-probe`; set `STATSBOMB_PROBE_CACHE_DIR` to use another location. Subsequent runs reuse the cache, so no downloaded data is added to Git.

## Pinned source

- Provider: [StatsBomb Open Data](https://github.com/statsbomb/open-data)
- Archive commit: `4b73468fc5b0f1950f9f66fada70ad3a4f9327cb`
- Match list: `data/matches/2/27.json` (Premier League, 2015/16)
- Target: match `3754070`, Aston Villa 0–0 Newcastle United, 2016-05-07
- Target events: `data/events/3754070.json`, Git blob SHA `3d1d782df3cc351871588712e6167c9bb69754d9`

The script discovers each prior-match timeline's immutable blob SHA from the pinned Git tree and includes those hashes in its output. It normalizes event timelines through the same `normaliseStatsBombEvents()` implementation used by the registered source.

## Reading the output

The JSON includes two engine runs:

- `preMatch` uses only the teams' prior five-result form and 20-match profile inputs. It does **not** pass the target match's final event stats to the engine.
- `engine` is a post-match provenance diagnostic and includes the target event timeline's observed xG and other match stats. It is **not** a clean prediction or backtest because those observations are only known after the match.

Both runs report lambda evidence, input provenance, sample/coverage diagnostics, and picks. StatsBomb attribution is included in the output, consistent with the Open Data repository's request to identify StatsBomb as the source when sharing analysis based on its data.
