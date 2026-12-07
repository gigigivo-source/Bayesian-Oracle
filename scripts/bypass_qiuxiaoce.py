#!/usr/bin/env python3
"""Fetch one fixture's public Qiuxiaoce-compatible JSON and emit canonical observations."""

from _bypass_json import run


if __name__ == "__main__":
    raise SystemExit(run("qiuxiaoce", "QIUXIAOCE_BYPASS_URL", "QIUXIAOCE_BYPASS_TOKEN"))
