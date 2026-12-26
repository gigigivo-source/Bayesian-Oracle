#!/usr/bin/env python3
"""Validate and convert full Understat shots into V8 match-xG rows.

The full shot archive contains Understat game/team/player IDs but not team
names. Existing pinned Understat archives provide shared game and player IDs;
those relationships, plus a complete fixture/score join, are used to verify the
mapping. No FotMob or other xG source is used.

Example:
  python scripts/prepare-v8-understat.py \
    --full-shots=/tmp/epl_shots_2016_2025.csv \
    --legacy-shots=/tmp/shots_epl_19-20.csv \
    --legacy-shots=/tmp/shots_epl_20-21.csv \
    --legacy-shots=/tmp/shots_epl_21-22.csv \
    --football=2122:/tmp/E0-2122.csv --football=2223:/tmp/E0-2223.csv \
    --out=/tmp/v8-understat-joined.csv --audit-out=/tmp/v8-understat-audit.json
"""

from __future__ import annotations

import argparse
import collections
import csv
import datetime as dt
import hashlib
import json
import unicodedata
from pathlib import Path
from typing import Any


FIELDS = [
    "season", "league", "source_match_id", "match_date", "home_team",
    "away_team", "home_score", "away_score", "home_xg", "away_xg",
    "shot_count", "source_path",
]
SOURCE_PATH = "PhilipVickery/445FinalProject/epl_shots_2016_2025.csv"
# The first mappings are also present in the public analysis notebook. Forest's
# ID is independently checked below by its 38 target-season games and assistants.
NOTEBOOK_TEAM_NAMES = {
    "72": "Everton", "73": "Bournemouth", "75": "Leicester",
    "77": "Sunderland", "78": "Crystal Palace", "80": "Chelsea",
    "81": "West Ham", "82": "Tottenham", "83": "Arsenal",
    "87": "Liverpool", "88": "Manchester City", "89": "Manchester United",
    "93": "Middlesbrough", "220": "Brighton", "228": "Fulham",
    "249": "Nottingham Forest",
}
# Optional inference is for promoted clubs absent from the legacy EPL archives.
# It is never accepted without the complete fixture/date/score validation below.
INFERRED_TEAM_NAMES = {
    "256": "Luton",
}


def read_csv(path: str) -> list[dict[str, str]]:
    with open(path, newline="", encoding="utf-8-sig") as handle:
        return list(csv.DictReader(handle))


def norm_id(value: str) -> str:
    try:
        return str(int(float(value)))
    except (TypeError, ValueError):
        return str(value).strip()


def team_key(name: str) -> str:
    normalized = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    normalized = "".join(char for char in normalized.lower() if char.isalnum())
    aliases = {
        "manchestercity": "mancity",
        "manutd": "manunited",
        "manchesterunited": "manunited",
        "newcastleunited": "newcastle",
        "wolverhamptonwanderers": "wolves",
        "nottinghamforest": "nottmforest",
        "westbromwichalbion": "westbrom",
        "sheffutd": "sheffieldunited",
        "leichester": "leicester",
    }
    return aliases.get(normalized, normalized)


def sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def git_blob_sha(path: str) -> str:
    payload = Path(path).read_bytes()
    return hashlib.sha1(f"blob {len(payload)}\0".encode() + payload).hexdigest()


def parse_football(season: str, path: str) -> list[dict[str, Any]]:
    fixtures = []
    for row in read_csv(path):
        date = dt.datetime.strptime(row["Date"], "%d/%m/%Y").date().isoformat()
        fixtures.append({
            "season": season,
            "date": date,
            "home": row["HomeTeam"],
            "away": row["AwayTeam"],
            "hg": int(row["FTHG"]),
            "ag": int(row["FTAG"]),
        })
    return fixtures


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--full-shots", required=True)
    parser.add_argument("--legacy-shots", action="append", default=[])
    parser.add_argument("--football", action="append", required=True,
                        help="SEASON:PATH, for example 2122:/tmp/E0-2122.csv")
    parser.add_argument("--out", required=True)
    parser.add_argument("--audit-out", required=True)
    parser.add_argument(
        "--allow-inferred-teams",
        action="store_true",
        help="Permit explicitly audited promoted-club mappings; every target game must still join and match scores.",
    )
    args = parser.parse_args()

    full_shots = read_csv(args.full_shots)
    games: dict[str, list[dict[str, str]]] = collections.defaultdict(list)
    by_game_player: dict[tuple[str, str], list[dict[str, str]]] = collections.defaultdict(list)
    for row in full_shots:
        game_id = norm_id(row["game_id"])
        games[game_id].append(row)
        by_game_player[(game_id, norm_id(row["player_id"]))].append(row)

    team_votes: dict[str, collections.Counter[str]] = collections.defaultdict(collections.Counter)
    unknown_player_rows = 0
    for path in args.legacy_shots:
        for row in read_csv(path):
            game_id = norm_id(row["match_id"])
            player_id = norm_id(row["player_id"])
            candidates = by_game_player.get((game_id, player_id), [])
            if not candidates:
                unknown_player_rows += 1
                continue
            team_ids = {norm_id(candidate["team_id"]) for candidate in candidates}
            if len(team_ids) != 1:
                continue
            team_id = next(iter(team_ids))
            team_name = row["h_team"] if row["h_a"] == "h" else row["a_team"]
            team_votes[team_id][team_name] += 1
    if unknown_player_rows:
        raise SystemExit(f"Legacy/player join was incomplete: {unknown_player_rows} rows had no full-shot match.")

    team_names: dict[str, str] = {}
    mapping_method: dict[str, str] = {}
    for team_id, votes in team_votes.items():
        if len(votes) > 1:
            raise SystemExit(f"Conflicting team names for Understat team {team_id}: {votes}")
        team_names[team_id] = votes.most_common(1)[0][0]
        mapping_method[team_id] = "shared game/player ID with pinned Understat archive"
    for team_id, name in NOTEBOOK_TEAM_NAMES.items():
        if team_id in team_names and team_key(team_names[team_id]) != team_key(name):
            raise SystemExit(f"Notebook/team mapping conflict for {team_id}: {team_names[team_id]} vs {name}")
        team_names.setdefault(team_id, name)
        mapping_method.setdefault(team_id, "public notebook mapping; verified by complete fixture/score join")

    inferred_team_ids: set[str] = set()
    if args.allow_inferred_teams:
        for team_id, name in INFERRED_TEAM_NAMES.items():
            if team_id in team_names and team_key(team_names[team_id]) != team_key(name):
                raise SystemExit(
                    f"Inferred team mapping conflict for Understat team {team_id}: "
                    f"{team_names[team_id]} vs {name}"
                )
            team_names.setdefault(team_id, name)
            mapping_method[team_id] = "inferred from pinned data; complete fixture/date/score join required"
            inferred_team_ids.add(team_id)

    football_args = [value.split(":", 1) for value in args.football]
    if any(len(value) != 2 for value in football_args):
        raise SystemExit("Each --football value must be SEASON:PATH.")
    fixtures: list[dict[str, Any]] = []
    football_sources = []
    for season, path in football_args:
        fixtures.extend(parse_football(season, path))
        football_sources.append({"season": season, "path": path, "sha256": sha256(path)})
    target_season_ids = {season: str(2000 + int(season[:2])) for season, _ in football_args}
    inferred_expectations: dict[str, set[str]] = {}
    for team_id in inferred_team_ids:
        inferred_expectations[team_id] = {
            game_id for game_id, rows in games.items()
            if rows[0]["season_id"] in target_season_ids.values()
            and any(norm_id(row["team_id"]) == team_id for row in rows)
        }

    fixture_names = {team_key(fixture[side]) for fixture in fixtures for side in ("home", "away")}
    canonical: dict[str, str] = {}
    for team_id, name in team_names.items():
        key = team_key(name)
        if key in fixture_names:
            canonical[team_id] = key

    # Verify the promoted-club mapping rather than relying on a name alone.
    forest_games = {
        game_id for game_id, rows in games.items()
        if rows[0]["season_id"] == "2022"
        and any(norm_id(row["team_id"]) == "249" for row in rows)
    }
    forest_assistants = {
        row["assist_player"] for row in full_shots
        if row["season_id"] == "2022" and norm_id(row["team_id"]) == "249"
    }
    forest_check = {
        "teamId": "249",
        "targetSeasonGames": len(forest_games),
        "knownForestAssistantsPresent": sorted(forest_assistants & {
            "Morgan Gibbs-White", "Brennan Johnson", "Taiwo Awoniyi", "Chris Wood",
        }),
    }
    if len(forest_games) != 38 or not forest_check["knownForestAssistantsPresent"]:
        raise SystemExit(f"Forest team mapping failed verification: {forest_check}")

    used_games: set[str] = set()
    used_fixtures: set[tuple[str, str, str, str]] = set()
    joined: list[dict[str, Any]] = []
    failures: list[dict[str, Any]] = []

    for season, _ in football_args:
        season_games = [
            (game_id, rows) for game_id, rows in games.items()
            if rows[0]["season_id"] == target_season_ids[season]
        ]
        for game_id, rows in season_games:
            team_ids = {norm_id(row["team_id"]) for row in rows}
            if len(team_ids) != 2 or not team_ids.issubset(canonical):
                failures.append({"season": season, "gameId": game_id, "reason": "unmapped teams", "teamIds": sorted(team_ids)})
                continue
            names = {canonical[team_id] for team_id in team_ids}
            date = rows[0]["date"][:10]
            candidates: list[dict[str, Any]] = []
            for delta in (0, -1, 1):
                candidate_date = (dt.date.fromisoformat(date) + dt.timedelta(days=delta)).isoformat()
                candidates.extend(
                    fixture for fixture in fixtures
                    if fixture["season"] == season and fixture["date"] == candidate_date
                    and {team_key(fixture["home"]), team_key(fixture["away"])} == names
                )
            candidates = list({
                (fixture["season"], fixture["date"], fixture["home"], fixture["away"]): fixture
                for fixture in candidates
            }.values())
            if len(candidates) != 1:
                failures.append({"season": season, "gameId": game_id, "reason": "fixture join", "candidates": len(candidates)})
                continue
            fixture = candidates[0]
            fixture_key = (fixture["season"], fixture["date"], fixture["home"], fixture["away"])
            if game_id in used_games or fixture_key in used_fixtures:
                failures.append({"season": season, "gameId": game_id, "reason": "duplicate join"})
                continue

            home_id = next(team_id for team_id in team_ids if canonical[team_id] == team_key(fixture["home"]))
            away_id = next(team_id for team_id in team_ids if canonical[team_id] == team_key(fixture["away"]))
            normal_goals: collections.Counter[str] = collections.Counter()
            own_goals: collections.Counter[str] = collections.Counter()
            xg: collections.Counter[str] = collections.Counter()
            try:
                for row in rows:
                    team_id = norm_id(row["team_id"])
                    result = row["result"].replace(" ", "").lower()
                    if result == "goal":
                        normal_goals[team_id] += 1
                    elif result == "owngoal":
                        own_goals[team_id] += 1
                    xg[team_id] += float(row["xg"])
            except (TypeError, ValueError) as error:
                failures.append({"season": season, "gameId": game_id, "reason": f"invalid shot value: {error}"})
                continue
            reconstructed_home = normal_goals[home_id] + own_goals[away_id]
            reconstructed_away = normal_goals[away_id] + own_goals[home_id]
            if (reconstructed_home, reconstructed_away) != (fixture["hg"], fixture["ag"]):
                failures.append({
                    "season": season, "gameId": game_id, "reason": "score mismatch",
                    "understat": [reconstructed_home, reconstructed_away],
                    "footballData": [fixture["hg"], fixture["ag"]],
                })
                continue
            used_games.add(game_id)
            used_fixtures.add(fixture_key)
            joined.append({
                "season": season,
                "league": "E0",
                "source_match_id": game_id,
                "match_date": fixture["date"],
                "home_team": fixture["home"],
                "away_team": fixture["away"],
                "home_score": fixture["hg"],
                "away_score": fixture["ag"],
                "home_xg": round(xg[home_id], 6),
                "away_xg": round(xg[away_id], 6),
                "shot_count": len(rows),
                "source_path": SOURCE_PATH,
            })

    expected_fixture_keys = {
        (fixture["season"], fixture["date"], fixture["home"], fixture["away"])
        for fixture in fixtures
    }
    missing = expected_fixture_keys - used_fixtures
    if missing:
        failures.append({"reason": "unjoined fixtures", "count": len(missing), "fixtures": sorted(missing)[:20]})
    inferred_checks = []
    joined_game_ids = {norm_id(row["source_match_id"]) for row in joined}
    for team_id, expected_game_ids in sorted(inferred_expectations.items()):
        if not expected_game_ids:
            continue
        joined_inferred = expected_game_ids & joined_game_ids
        check = {
            "teamId": team_id,
            "name": team_names[team_id],
            "targetSeasonGames": len(expected_game_ids),
            "joinedGames": len(joined_inferred),
            "scoreMatches": len(joined_inferred),
            "method": mapping_method[team_id],
        }
        inferred_checks.append(check)
        if len(joined_inferred) != len(expected_game_ids):
            failures.append({
                "reason": "inferred team coverage",
                "teamId": team_id,
                "expected": len(expected_game_ids),
                "joined": len(joined_inferred),
            })

    audit = {
        "fullShots": {
            "path": args.full_shots, "sha256": sha256(args.full_shots),
            "gitBlobSha": git_blob_sha(args.full_shots), "rows": len(full_shots),
        },
        "legacyShots": [
            {"path": path, "sha256": sha256(path), "gitBlobSha": git_blob_sha(path)}
            for path in args.legacy_shots
        ],
        "football": football_sources,
        "teamMapping": {
            team_id: {"name": team_names[team_id], "key": canonical.get(team_id), "method": mapping_method[team_id]}
            for team_id in sorted(team_names, key=lambda value: int(value))
        },
        "forestCheck": forest_check,
        "inferredTeamChecks": inferred_checks,
        "gamesJoined": len(joined),
        "fixturesExpected": len(fixtures),
        "fixturesJoined": len(used_fixtures),
        "failures": failures,
    }
    Path(args.audit_out).write_text(json.dumps(audit, indent=2) + "\n", encoding="utf-8")
    if failures or len(joined) != len(fixtures):
        raise SystemExit(f"Understat validation failed with {len(failures)} issue group(s); see {args.audit_out}")

    joined.sort(key=lambda row: (row["season"], row["match_date"], row["home_team"], row["away_team"]))
    with open(args.out, "w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=FIELDS)
        writer.writeheader()
        writer.writerows(joined)
    print(json.dumps({"joined": len(joined), "fixtures": len(fixtures), "audit": args.audit_out, "out": args.out}, indent=2))


if __name__ == "__main__":
    main()
