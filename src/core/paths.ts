import fs from "node:fs/promises";
import path from "node:path";

import type { ProviderId } from "./types.js";

/**
 * Everything this plugin persists lives under LOCALAPPDATA, independent of where the
 * .sdPlugin folder is installed: cache and refresh state are not secrets, credentials are
 * a DPAPI blob (see credentials.ts).
 */
const base = process.env.LOCALAPPDATA ?? process.env.HOME ?? process.cwd();

export const dataDir = path.join(base, "santander-cards-sd");

/**
 * The single-file cache from when Santander was the only bank. It is still read as Santander's
 * cache when `cache-santander.json` does not exist yet, and it is never rewritten or deleted: an
 * installed instance has to keep its dates.
 */
export const legacyCacheFile = path.join(dataDir, "cache.json");

/** One cache per provider: `cache-<provider>.json`, so two banks never share a file. */
export function cacheFileFor(provider: ProviderId): string {
  return path.join(dataDir, `cache-${provider}.json`);
}

export const stateFile = path.join(dataDir, "state.json");

/**
 * The single-file DPAPI blob from when Santander was the only bank. It is still read as Santander's
 * credential until `credentials-santander.bin` exists, and it is never rewritten or deleted: an
 * installed instance has to keep working with what it already saved.
 */
export const credentialsFile = path.join(dataDir, "credentials.bin");

/** One credential blob per provider: `credentials-<provider>.bin`, so two banks never share one. */
export function credentialsFileFor(provider: ProviderId): string {
  return path.join(dataDir, `credentials-${provider}.bin`);
}

export const logFile = path.join(dataDir, "plugin.log");

export async function ensureDataDir(): Promise<void> {
  await fs.mkdir(dataDir, { recursive: true });
}

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await ensureDataDir();
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(tmp, file);
}
