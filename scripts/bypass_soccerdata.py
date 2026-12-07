#!/usr/bin/env python3
"""Fetch one fixture's public Soccerdata-compatible JSON and emit canonical observations."""

from _bypass_json import run


if __name__ == "__main__":
    raise SystemExit(run("soccerdata", "SOCCERDATA_BYPASS_URL", "SOCCERDATA_BYPASS_TOKEN"))
