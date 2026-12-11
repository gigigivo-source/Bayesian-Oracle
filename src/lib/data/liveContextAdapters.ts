import type { FixtureLite } from "../espn";
import { fetchWithTimeout } from "./http";

export type LiveContextSourceStatus = "succeeded" | "no-data" | "failed" | "skipped";

export interface LiveContextSourceAttempt {
  source: "FPL API" | "Open-Meteo";
  status: LiveContextSourceStatus;
  detail: string;
  dataPoints: number;
}

export interface LiveContextSourceEvent {
  type: "source-started" | "source-result";
  source_name: LiveContextSourceAttempt["source"];
  status?: LiveContextSourceStatus;
  detail?: string;
  data_points?: number;
}

export interface LiveContextData {
  fpl: {
    applicable: boolean;
    matchedTeams: number;
    flaggedPlayers: number;
  } | null;
  weather: {
    venue: string;
    temperatureC: number | null;
    precipitationMm: number | null;
    observedAt: string;
  } | null;
  attempts: LiveContextSourceAttempt[];
}

interface FplTeam {
  id?: unknown;
  name?: unknown;
  short_name?: unknown;
}

interface FplElement {
  team?: unknown;
  status?: unknown;
  chance_of_playing_next_round?: unknown;
}

interface FplBootstrap {
  teams?: FplTeam[];
  elements?: FplElement[];
}

interface GeocodingLocation {
  name?: unknown;
  latitude?: unknown;
  longitude?: unknown;
}

interface GeocodingResponse {
  results?: GeocodingLocation[];
}

interface OpenMeteoForecast {
  hourly?: {
    time?: unknown;
    temperature_2m?: unknown;
    precipitation?: unknown;
  };
}

const SOURCE_TIMEOUT_MS = 60_000;
const FPL_BOOTSTRAP_URL = "https://fantasy.premierleague.com/api/bootstrap-static/";
const OPEN_METEO_GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const OPEN_METEO_FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const MAX_FORECAST_DAYS = 16;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizedTeam(value: string): string {
  return value.toLocaleLowerCase("en-US")
    .replace(/&/g, " and ")
    .replace(/\b(fc|afc|cf|sc)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function teamNamesMatch(first: string, second: string): boolean {
  const a = normalizedTeam(first);
  const b = normalizedTeam(second);
  return a.length > 2 && b.length > 2 && (a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `));
}

function resultEvent(attempt: LiveContextSourceAttempt): LiveContextSourceEvent {
  return {
    type: "source-result",
    source_name: attempt.source,
    status: attempt.status,
    detail: attempt.detail,
    data_points: attempt.dataPoints,
  };
}

async function fetchFplContext(
  fixture: FixtureLite,
  signal: AbortSignal,
  emit?: (event: LiveContextSourceEvent) => void,
): Promise<{ data: LiveContextData["fpl"]; attempt: LiveContextSourceAttempt }> {
  const source = "FPL API" as const;
  if (fixture.leagueSlug !== "eng.1") {
    const attempt: LiveContextSourceAttempt = {
      source,
      status: "skipped",
      detail: "FPL coverage applies to the English Premier League; this fixture is outside that competition.",
      dataPoints: 0,
    };
    emit?.(resultEvent(attempt));
    return { data: null, attempt };
  }

  emit?.({ type: "source-started", source_name: source });
  const response = await fetchWithTimeout(FPL_BOOTSTRAP_URL, {
    timeoutMs: SOURCE_TIMEOUT_MS,
    signal,
  });
  if (response.status !== "ok" || !isRecord(response.data)) {
    const attempt: LiveContextSourceAttempt = {
      source,
      status: response.status === "empty" ? "no-data" : "failed",
      detail: response.status === "timeout"
        ? "FPL API request timed out after the 60-second source bound."
        : `FPL API returned ${response.status}; no availability data was used.`,
      dataPoints: 0,
    };
    emit?.(resultEvent(attempt));
    return { data: null, attempt };
  }

  const body = response.data as FplBootstrap;
  const teams = Array.isArray(body.teams) ? body.teams : [];
  const elements = Array.isArray(body.elements) ? body.elements : [];
  const matched = teams.filter((team) => {
    const name = typeof team.name === "string" ? team.name : "";
    const shortName = typeof team.short_name === "string" ? team.short_name : "";
    return teamNamesMatch(name, fixture.home.name) || teamNamesMatch(shortName, fixture.home.abbrev) ||
      teamNamesMatch(name, fixture.away.name) || teamNamesMatch(shortName, fixture.away.abbrev);
  });
  const matchedIds = new Set(matched.flatMap((team) =>
    typeof team.id === "number" && Number.isInteger(team.id) ? [team.id] : [],
  ));
  if (matchedIds.size === 0) {
    const attempt: LiveContextSourceAttempt = {
      source,
      status: "no-data",
      detail: "FPL API responded, but neither fixture club matched a Premier League team; no player data was attached.",
      dataPoints: 0,
    };
    emit?.(resultEvent(attempt));
    return { data: { applicable: true, matchedTeams: 0, flaggedPlayers: 0 }, attempt };
  }

  const flaggedPlayers = elements.filter((player) => {
    if (typeof player.team !== "number" || !matchedIds.has(player.team)) return false;
    const status = typeof player.status === "string" ? player.status.toLowerCase() : "";
    const chance = typeof player.chance_of_playing_next_round === "number"
      ? player.chance_of_playing_next_round
      : null;
    return ["d", "i", "s", "u", "n"].includes(status) || (chance !== null && chance < 100);
  }).length;
  const attempt: LiveContextSourceAttempt = {
    source,
    status: "succeeded",
    detail: `FPL returned data for ${matchedIds.size} fixture club(s); ${flaggedPlayers} roster entries carry an unavailability/doubt flag.`,
    dataPoints: flaggedPlayers,
  };
  emit?.(resultEvent(attempt));
  return {
    data: { applicable: true, matchedTeams: matchedIds.size, flaggedPlayers },
    attempt,
  };
}

function forecastWindow(fixtureDate: Date, now: Date): boolean {
  const days = (fixtureDate.getTime() - now.getTime()) / 86_400_000;
  return Number.isFinite(days) && days >= -0.5 && days <= MAX_FORECAST_DAYS;
}

async function fetchOpenMeteoContext(
  fixture: FixtureLite,
  signal: AbortSignal,
  emit?: (event: LiveContextSourceEvent) => void,
): Promise<{ data: LiveContextData["weather"]; attempt: LiveContextSourceAttempt }> {
  const source = "Open-Meteo" as const;
  const venue = fixture.venue?.trim();
  const kickoff = new Date(fixture.date);
  if (!venue) {
    const attempt: LiveContextSourceAttempt = {
      source,
      status: "skipped",
      detail: "Fixture has no venue location to resolve; Open-Meteo was not queried.",
      dataPoints: 0,
    };
    emit?.(resultEvent(attempt));
    return { data: null, attempt };
  }
  if (fixture.state === "post" || !forecastWindow(kickoff, new Date())) {
    const attempt: LiveContextSourceAttempt = {
      source,
      status: "skipped",
      detail: "Open-Meteo forecast endpoint does not cover this fixture's kickoff date; no historical/current substitute was used.",
      dataPoints: 0,
    };
    emit?.(resultEvent(attempt));
    return { data: null, attempt };
  }

  emit?.({ type: "source-started", source_name: source });
  const geocodeUrl = new URL(OPEN_METEO_GEOCODING_URL);
  geocodeUrl.searchParams.set("name", venue);
  geocodeUrl.searchParams.set("count", "1");
  geocodeUrl.searchParams.set("language", "en");
  geocodeUrl.searchParams.set("format", "json");
  const geocode = await fetchWithTimeout(geocodeUrl.toString(), {
    timeoutMs: SOURCE_TIMEOUT_MS,
    signal,
  });
  if (geocode.status !== "ok" || !isRecord(geocode.data)) {
    const attempt: LiveContextSourceAttempt = {
      source,
      status: geocode.status === "timeout" ? "failed" : "no-data",
      detail: geocode.status === "timeout"
        ? "Open-Meteo geocoding exceeded the 60-second source bound."
        : `Open-Meteo could not resolve the fixture venue (${geocode.status}).`,
      dataPoints: 0,
    };
    emit?.(resultEvent(attempt));
    return { data: null, attempt };
  }
  const location = (geocode.data as GeocodingResponse).results?.[0];
  if (!location || typeof location.latitude !== "number" || typeof location.longitude !== "number") {
    const attempt: LiveContextSourceAttempt = {
      source,
      status: "no-data",
      detail: "Open-Meteo returned no coordinate match for the fixture venue; no weather estimate was substituted.",
      dataPoints: 0,
    };
    emit?.(resultEvent(attempt));
    return { data: null, attempt };
  }

  const forecastUrl = new URL(OPEN_METEO_FORECAST_URL);
  forecastUrl.searchParams.set("latitude", String(location.latitude));
  forecastUrl.searchParams.set("longitude", String(location.longitude));
  forecastUrl.searchParams.set("hourly", "temperature_2m,precipitation");
  forecastUrl.searchParams.set("timezone", "UTC");
  forecastUrl.searchParams.set("forecast_days", String(MAX_FORECAST_DAYS));
  const forecast = await fetchWithTimeout(forecastUrl.toString(), {
    timeoutMs: SOURCE_TIMEOUT_MS,
    signal,
  });
  if (forecast.status !== "ok" || !isRecord(forecast.data)) {
    const attempt: LiveContextSourceAttempt = {
      source,
      status: forecast.status === "timeout" ? "failed" : "no-data",
      detail: forecast.status === "timeout"
        ? "Open-Meteo forecast exceeded the 60-second source bound."
        : `Open-Meteo forecast returned ${forecast.status}; no weather values were used.`,
      dataPoints: 0,
    };
    emit?.(resultEvent(attempt));
    return { data: null, attempt };
  }

  const hourly = (forecast.data as OpenMeteoForecast).hourly;
  const times = Array.isArray(hourly?.time) ? hourly.time : [];
  const temperatures = Array.isArray(hourly?.temperature_2m) ? hourly.temperature_2m : [];
  const precipitation = Array.isArray(hourly?.precipitation) ? hourly.precipitation : [];
  const targetHour = new Date(kickoff);
  targetHour.setUTCMinutes(0, 0, 0);
  const targetIndex = times.findIndex((value) => value === targetHour.toISOString().slice(0, 16));
  if (targetIndex < 0) {
    const attempt: LiveContextSourceAttempt = {
      source,
      status: "no-data",
      detail: "Open-Meteo did not return an hourly observation for the kickoff hour.",
      dataPoints: 0,
    };
    emit?.(resultEvent(attempt));
    return { data: null, attempt };
  }
  const temperatureValue = temperatures[targetIndex];
  const precipitationValue = precipitation[targetIndex];
  const temperatureC = typeof temperatureValue === "number" && Number.isFinite(temperatureValue)
    ? temperatureValue
    : null;
  const precipitationMm = typeof precipitationValue === "number" && Number.isFinite(precipitationValue)
    ? precipitationValue
    : null;
  const dataPoints = Number(temperatureC !== null) + Number(precipitationMm !== null);
  const attempt: LiveContextSourceAttempt = {
    source,
    status: dataPoints > 0 ? "succeeded" : "no-data",
    detail: dataPoints > 0
      ? `Open-Meteo provided ${dataPoints} kickoff-hour weather value(s) for the resolved venue location.`
      : "Open-Meteo's kickoff-hour row had no usable weather values.",
    dataPoints,
  };
  emit?.(resultEvent(attempt));
  return {
    data: dataPoints > 0
      ? { venue, temperatureC, precipitationMm, observedAt: String(times[targetIndex]) }
      : null,
    attempt,
  };
}

/** Public, no-key adapters. Each result is context only and never fabricates a match statistic. */
export async function fetchLiveContextSources(
  fixture: FixtureLite,
  signal: AbortSignal,
  emit?: (event: LiveContextSourceEvent) => void,
): Promise<LiveContextData> {
  const [fpl, weather] = await Promise.all([
    fetchFplContext(fixture, signal, emit).catch((error: unknown) => {
      const attempt: LiveContextSourceAttempt = {
        source: "FPL API",
        status: "failed",
        detail: error instanceof Error ? `FPL API adapter failed: ${error.message}` : "FPL API adapter failed.",
        dataPoints: 0,
      };
      emit?.(resultEvent(attempt));
      return { data: null, attempt };
    }),
    fetchOpenMeteoContext(fixture, signal, emit).catch((error: unknown) => {
      const attempt: LiveContextSourceAttempt = {
        source: "Open-Meteo",
        status: "failed",
        detail: error instanceof Error ? `Open-Meteo adapter failed: ${error.message}` : "Open-Meteo adapter failed.",
        dataPoints: 0,
      };
      emit?.(resultEvent(attempt));
      return { data: null, attempt };
    }),
  ]);
  return {
    fpl: fpl.data,
    weather: weather.data,
    attempts: [fpl.attempt, weather.attempt],
  };
}
