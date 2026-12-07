"""Shared, fail-soft JSON bridge for the authorized public-data Python adapters."""

from __future__ import annotations

import json
import math
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any

MAX_RESPONSE_BYTES = 1_000_000
REQUEST_TIMEOUT_SECONDS = 2.5

METRIC_FIELDS: dict[str, tuple[str, tuple[str, ...]]] = {
    "team_xG": ("goals", ("team_xG", "team_xg", "xg", "expected_goals", "expectedGoals")),
    "team_xGA": ("goals", ("team_xGA", "team_xga", "xga", "expected_goals_against", "expectedGoalsAgainst")),
    "goals_scored": ("goals", ("goals_scored", "goalsScored", "goals_for", "goalsFor", "goals")),
    "goals_conceded": ("goals", ("goals_conceded", "goalsConceded", "goals_against", "goalsAgainst")),
    "corner_average_per_game": ("corners_per_game", ("corner_average_per_game", "cornerAveragePerGame", "avg_corners_per_game", "avgCornersPerGame", "corners_per_game")),
    "raw_corner_count": ("corners", ("raw_corner_count", "rawCornerCount", "corners", "corner_count", "cornerCount")),
}

AVERAGE_BASES = {"season_average", "rolling_average", "historical_average"}
ALL_BASES = AVERAGE_BASES | {"match_observation"}


def _failure(reason: str, message: str, http_status: int | None = None) -> dict[str, Any]:
    output: dict[str, Any] = {"kind": "failure", "reason": reason, "message": message}
    if http_status is not None:
        output["http_status"] = http_status
    return output


def _record(value: Any) -> dict[str, Any] | None:
    return value if isinstance(value, dict) else None


def _text(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        candidate = float(value)
    elif isinstance(value, str) and value.strip():
        try:
            candidate = float(value.strip())
        except ValueError:
            return None
    else:
        return None
    return candidate if math.isfinite(candidate) and candidate >= 0 else None


def _canonical_team_name(value: str) -> str:
    normalized = value.lower()
    normalized = re.sub(r"\b(fc|cf|afc|sc|club|the)\b", " ", normalized)
    return re.sub(r"[^a-z0-9]+", "", normalized)


def _as_of_date(value: Any) -> str:
    candidate = _text(value)
    if candidate:
        try:
            return datetime.fromisoformat(candidate.replace("Z", "+00:00")).date().isoformat()
        except ValueError:
            try:
                return datetime.strptime(candidate[:10], "%Y-%m-%d").date().isoformat()
            except ValueError:
                pass
    return datetime.now(timezone.utc).date().isoformat()


def _timestamp(value: Any) -> str:
    candidate = _text(value)
    if candidate:
        try:
            parsed = datetime.fromisoformat(candidate.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        except ValueError:
            pass
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _measurement_basis(value: Any, metric: str, team_value: dict[str, Any] | None) -> str | None:
    basis = _text(team_value.get("measurement_basis") if team_value else None)
    basis = basis or _text(team_value.get("basis") if team_value else None)
    basis = basis or _text(value)
    if basis not in ALL_BASES:
        return None
    if metric == "corner_average_per_game" and basis not in AVERAGE_BASES:
        return None
    if metric == "raw_corner_count" and basis != "match_observation":
        return None
    return basis


def _sample_size(root: dict[str, Any], team_value: dict[str, Any] | None) -> int | None:
    raw = team_value.get("sample_size", team_value.get("samples")) if team_value else None
    if raw is None:
        raw = root.get("sample_size", root.get("samples"))
    value = _number(raw)
    if value is None:
        return None
    return int(value) if value.is_integer() else None


def _value_and_metadata(value: Any) -> tuple[float | None, dict[str, Any] | None]:
    if isinstance(value, dict):
        candidate = value.get("value", value.get("average", value.get("mean", value.get("avg"))))
        return _number(candidate), value
    return _number(value), None


def _team_records(root: dict[str, Any], fixture_context: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    home = _record(root.get("home", root.get("home_team", root.get("homeTeam"))))
    away = _record(root.get("away", root.get("away_team", root.get("awayTeam"))))
    if home is not None and away is not None:
        return home, away

    teams = root.get("teams")
    if not isinstance(teams, list):
        return None, None
    home_name = _text(fixture_context.get("homeTeam")) or ""
    away_name = _text(fixture_context.get("awayTeam")) or ""
    matched: dict[str, dict[str, Any]] = {}
    for candidate in teams:
        item = _record(candidate)
        if item is None:
            continue
        name = _text(item.get("team_name", item.get("teamName", item.get("name"))))
        if not name:
            continue
        normalized = _canonical_team_name(name)
        if normalized and normalized == _canonical_team_name(home_name):
            matched["home"] = _record(item.get("statistics", item.get("stats"))) or item
        elif normalized and normalized == _canonical_team_name(away_name):
            matched["away"] = _record(item.get("statistics", item.get("stats"))) or item
    return matched.get("home"), matched.get("away")


def _canonical_observation(
    metric: str,
    value: float,
    basis: str,
    side: str,
    fixture: dict[str, Any],
    root: dict[str, Any],
    team_value: dict[str, Any] | None,
    source_name: str,
) -> dict[str, Any]:
    unit = METRIC_FIELDS[metric][0]
    team_id = fixture["canonical_home_team_id"] if side == "home" else fixture["canonical_away_team_id"]
    timestamp = _timestamp(team_value.get("timestamp") if team_value else root.get("timestamp"))
    as_of = _as_of_date(
        team_value.get("as_of_date") if team_value else root.get("as_of_date", root.get("as_of"))
    )
    observation: dict[str, Any] = {
        "metric": metric,
        "value": value,
        "unit": unit,
        "measurement_basis": basis,
        "subject": {
            "entity_type": "team",
            "canonical_team_id": team_id,
            "canonical_competition_id": fixture["canonical_competition_id"],
            "canonical_event_id": fixture["canonical_event_id"],
            "home_away_orientation": side,
        },
        "provenance": {
            "source_name": source_name,
            "timestamp": timestamp,
            "as_of_date": as_of,
            "measurement_basis": basis,
            "sample_size": _sample_size(root, team_value),
            "fetch_method": "python_scraper",
        },
    }
    return observation


def _normalise_payload(
    payload: Any,
    request: dict[str, Any],
    source_name: str,
) -> dict[str, Any]:
    root = _record(payload)
    if root is None:
        return _failure("environment-unreachable", "Provider returned a JSON value that was not an object.")
    if isinstance(root.get("data"), dict):
        root = root["data"]

    fixture = _record(request.get("fixture"))
    fixture_context = _record(request.get("fixture_context"))
    if fixture is None or fixture_context is None:
        return _failure("identity-mismatch", "The canonical fixture and provider query context are required.")
    required_identity = (
        "canonical_competition_id",
        "canonical_event_id",
        "canonical_home_team_id",
        "canonical_away_team_id",
    )
    if any(not _text(fixture.get(key)) for key in required_identity):
        return _failure("identity-mismatch", "The canonical fixture identity is incomplete.")

    requested = request.get("fields")
    if not isinstance(requested, list):
        return _failure("identity-mismatch", "Requested canonical fields are required.")
    fields = [field for field in requested if isinstance(field, str) and field in METRIC_FIELDS]
    if not fields:
        return {"kind": "observations", "observations": []}

    home, away = _team_records(root, fixture_context)
    if home is None or away is None:
        return {"kind": "observations", "observations": []}

    observations: list[dict[str, Any]] = []
    root_basis = root.get("measurement_basis", root.get("basis"))
    basis_by_metric = _record(root.get("measurement_bases")) or {}
    root_timestamp = root.get("timestamp", root.get("updated_at"))
    root_as_of = root.get("as_of_date", root.get("as_of"))
    metadata_root = {
        "sample_size": root.get("sample_size", root.get("samples")),
        "timestamp": root_timestamp,
        "as_of_date": root_as_of,
    }

    for metric in fields:
        aliases = METRIC_FIELDS[metric][1]
        basis_value = basis_by_metric.get(metric, root_basis)
        for side, team in (("home", home), ("away", away)):
            raw_value = next((team[key] for key in aliases if key in team), None)
            numeric_value, team_metadata = _value_and_metadata(raw_value)
            if numeric_value is None:
                continue
            basis = _measurement_basis(basis_value, metric, team_metadata)
            if basis is None:
                continue
            metadata = dict(metadata_root)
            if team_metadata:
                metadata.update(team_metadata)
            observations.append(_canonical_observation(
                metric,
                numeric_value,
                basis,
                side,
                fixture,
                metadata,
                team_metadata,
                source_name,
            ))

    return {"kind": "observations", "observations": observations}


def _request_url(endpoint: str, context: dict[str, Any], fields: list[str]) -> str | None:
    try:
        url = urllib.parse.urlsplit(endpoint)
        local_host = url.hostname in {"localhost", "127.0.0.1", "::1"}
        if url.scheme != "https" and not (url.scheme == "http" and local_host):
            return None
        params = {
            "event_id": str(context.get("eventId", "")),
            "league": str(context.get("leagueSlug", "")),
            "home": str(context.get("homeTeam", "")),
            "away": str(context.get("awayTeam", "")),
            "date": str(context.get("date", "")),
            "fields": ",".join(fields),
        }
        existing = urllib.parse.parse_qsl(url.query, keep_blank_values=True)
        existing_keys = {key for key, _ in existing}
        query = existing + [(key, value) for key, value in params.items() if key not in existing_keys]
        return urllib.parse.urlunsplit((url.scheme, url.netloc, url.path, urllib.parse.urlencode(query), url.fragment))
    except (TypeError, ValueError):
        return None


def _fetch(source_name: str, endpoint_env: str, token_env: str, request: dict[str, Any]) -> dict[str, Any]:
    endpoint = os.environ.get(endpoint_env, "").strip()
    if not endpoint:
        return _failure("environment-unreachable", f"{endpoint_env} is not configured; no request was made.")

    fixture_context = _record(request.get("fixture_context")) or {}
    fields = request.get("fields") if isinstance(request.get("fields"), list) else []
    fields = [field for field in fields if isinstance(field, str) and field in METRIC_FIELDS]
    url = _request_url(endpoint, fixture_context, fields)
    if not url:
        return _failure("environment-unreachable", "Configured provider endpoint must use HTTPS (HTTP is allowed only for localhost tests).")

    headers = {
        "Accept": "application/json",
        "User-Agent": "GigiGivo-Oracle/1.0 (authorized public data client)",
    }
    token = os.environ.get(token_env, "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"

    request_obj = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(request_obj, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                return _failure("environment-unreachable", "Provider response exceeded the 1 MB safety limit.")
            try:
                payload = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                return _failure("environment-unreachable", "Provider response was not valid JSON.")
    except urllib.error.HTTPError as error:
        if error.code == 403:
            return _failure(
                "environment-unreachable",
                "HTTP 403 from the public provider; access was not retried or circumvented.",
                403,
            )
        if error.code == 404:
            return _failure("provider-no-data", "Provider returned HTTP 404 for this fixture.", 404)
        if error.code == 401:
            return _failure("credential-unavailable", "Provider rejected the configured credential.", 401)
        return _failure("environment-unreachable", f"Provider returned HTTP {error.code}.", error.code)
    except (TimeoutError, urllib.error.URLError, OSError):
        return _failure("environment-unreachable", "Public provider request failed or timed out.")

    return _normalise_payload(payload, request, source_name)


def _read_request() -> dict[str, Any]:
    try:
        value = json.load(sys.stdin)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def _write_response(response: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(response, separators=(",", ":"), allow_nan=False) + "\n")


def run(source_name: str, endpoint_env: str, token_env: str) -> int:
    try:
        request = _read_request()
        _write_response(_fetch(source_name, endpoint_env, token_env, request))
        return 0
    except Exception:
        # The subprocess contract is always one valid JSON object on stdout.
        _write_response(_failure("environment-unreachable", "Python bypass adapter failed safely."))
        return 0
