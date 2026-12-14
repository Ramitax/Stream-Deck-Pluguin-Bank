/**
 * Cache and refresh-state persistence, plus the guards that keep the bank session safe.
 *
 * The cache holds dates, never secrets. State records login attempts so the plugin can honour "at
 * most one automated login per 24 h" across restarts.
 *
 * There is one cache file per provider (`cache-<provider>.json`), so two banks never share a file.
 * The single `cache.json` that older installs have is still read as Santander's cache while its own
 * file does not exist. It is never rewritten or deleted: an installed instance keeps the dates it
 * already had.
 */

import { cacheFileFor, legacyCacheFile, readJson, stateFile, writeJson } from "./paths.js";
import { COLLECTOR_RESULTS } from "./types.js";
import type {
  CacheFile,
  CollectorResultCode,
  ProviderId,
  RefreshSource,
  RefreshState,
} from "./types.js";

/** The legacy single-file cache is Santander's: it was written when Santander was the only bank. */
const LEGACY_CACHE_PROVIDER: ProviderId = "santander";

/** A cache older than this is shown dimmed, with a warning glyph, on the key. */
export const STALE_DAYS = 35;

/** Hard guard, independent of any button: one login attempt per 24 h. */
export const MIN_HOURS_BETWEEN_LOGINS = 24;

/** A non-forced refresh reuses the cache while it is younger than this. */
export const FRESH_HOURS = 24;

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSource(value: unknown): value is RefreshSource {
  return value === "browser-session" || value === "login" || value === "manual";
}

function isCollectorResult(value: unknown): value is CollectorResultCode {
  return typeof value === "string" && (COLLECTOR_RESULTS as readonly string[]).includes(value);
}

function isCacheFile(value: unknown): value is CacheFile {
  if (!isObject(value)) {
    return false;
  }
  if (value.version !== 1 || typeof value.refreshedAt !== "string" || !isSource(value.source)) {
    return false;
  }
  return Array.isArray(value.cards) && value.cards.every((card) => isObject(card) && typeof card.cardId === "string");
}

export async function readCache(provider: ProviderId): Promise<CacheFile | null> {
  const own = await readJson<unknown>(cacheFileFor(provider));
  if (isCacheFile(own)) {
    return own;
  }
  if (provider !== LEGACY_CACHE_PROVIDER) {
    return null;
  }
  // First run after the split: `cache-santander.json` does not exist yet, so the legacy file is
  // Santander's cache. It is only ever read; the next successful collection writes the new file.
  const legacy = await readJson<unknown>(legacyCacheFile);
  return isCacheFile(legacy) ? legacy : null;
}

export async function writeCache(provider: ProviderId, cache: CacheFile): Promise<void> {
  // Only this provider's file: another bank's cache and the legacy `cache.json` stay untouched.
  await writeJson(cacheFileFor(provider), cache);
}

export async function readState(): Promise<RefreshState> {
  const raw = await readJson<unknown>(stateFile);
  const record = isObject(raw) ? raw : {};

  const result = record.lastLoginResult;
  const collectorResult = record.lastCollectorResult;
  return {
    lastLoginAttemptAt: typeof record.lastLoginAttemptAt === "string" ? record.lastLoginAttemptAt : null,
    lastLoginResult: result === "ok" || result === "failed" ? result : null,
    lastError: typeof record.lastError === "string" ? record.lastError : null,
    lastCollectorAt: typeof record.lastCollectorAt === "string" ? record.lastCollectorAt : null,
    lastCollectorResult: isCollectorResult(collectorResult) ? collectorResult : null,
    lastCollectorMessage: typeof record.lastCollectorMessage === "string" ? record.lastCollectorMessage : null,
  };
}

export async function writeState(state: RefreshState): Promise<void> {
  await writeJson(stateFile, state);
}

/** Whole days elapsed since `iso`; an unreadable date counts as infinitely old. */
export function ageDays(iso: string, now: Date = new Date()): number {
  const started = Date.parse(iso);
  if (Number.isNaN(started)) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.floor((now.getTime() - started) / MS_PER_DAY);
}

/** Exact hours elapsed since `iso`; an unreadable date counts as infinitely long ago. */
export function hoursSince(iso: string, now: Date = new Date()): number {
  const started = Date.parse(iso);
  if (Number.isNaN(started)) {
    return Number.POSITIVE_INFINITY;
  }
  return (now.getTime() - started) / MS_PER_HOUR;
}

export function isStale(cache: CacheFile | null, now: Date = new Date()): boolean {
  return cache === null ? false : ageDays(cache.refreshedAt, now) >= STALE_DAYS;
}

/**
 * The single gate for automated logins: at most one attempt per 24 h, whatever its outcome and
 * whatever triggered it. A timestamp in the future (clock change) keeps the gate closed.
 */
export function canAttemptLogin(state: RefreshState, now: Date = new Date()): boolean {
  if (state.lastLoginAttemptAt === null) {
    return true;
  }
  return hoursSince(state.lastLoginAttemptAt, now) >= MIN_HOURS_BETWEEN_LOGINS;
}
