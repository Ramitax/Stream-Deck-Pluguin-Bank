/**
 * Refresh orchestration for the borrowed-session read.
 *
 * The plugin does not call this: it runs the startup collector, which is the only place allowed to
 * log in. The module stays as the borrowed-session building block that `scripts/check-guards.mjs`
 * covers, and nothing under `src/` imports it.
 *
 * One ego lite round borrows the session the user already has open and reads the cards inside that
 * page, because the bank answers 401 to the same token from Node. When there is no live session, or
 * the bank rejects it, a refresh reports exactly that and stops. Nothing here can spend a login
 * attempt, throw the user out of their own banking or occupy the bank's single session slot, and the
 * dates change once a month, so a cache plus an occasional read is enough.
 *
 * The result is always written to the selected provider's cache. The key never touches the network
 * by itself.
 */

import { FRESH_HOURS, hoursSince, readCache, readState, writeCache, writeState } from "./cache.js";
import type { CacheFile, CardDates, ProviderDefinition, ProviderId, ReadReason, RefreshSource } from "./types.js";
import { readCards } from "./session.js";

export interface RefreshResult {
  ok: boolean;
  cards?: CardDates[];
  source?: RefreshSource;
  error?: string;
  /**
   * Whether the round reached the bank. `false` when ego lite or the tab was missing, `null` when the
   * round never looked, because a non-forced refresh answered from a fresh cache.
   */
  hasLiveSession: boolean | null;
}

/** Keeps the state file intact, replacing only the last error. */
async function recordError(message: string | null): Promise<void> {
  const state = await readState();
  await writeState({ ...state, lastError: message });
}

const UNKNOWN_DETAIL = "error desconocido";

/** One message per reason: a single "no session" line hid whether the tab, the login or the bank had failed. */
export function reasonMessage(reason: ReadReason, detail: string | null): string {
  switch (reason) {
    case "ok":
      return "Datos actualizados.";
    case "no-tab":
      return "No encontré una pestaña de Santander abierta en ego lite. Abrila y volvé a intentar.";
    case "no-token":
      return "La pestaña de Santander no tiene sesión iniciada. Iniciá sesión en ego lite y volvé a intentar.";
    case "no-session":
      return "No hay una sesión abierta en el navegador. Iniciá sesión en el sitio del banco y volvé a intentar.";
    case "stale":
      return "La sesión de ego lite está vencida. Volvé a iniciar sesión en esa pestaña y probá de nuevo.";
    case "ego-error":
      return "No pude hablar con ego lite. Verificá que esté abierto y volvé a intentar.";
    case "api-unauthorized":
      return "Santander rechazó la sesión de ego lite. Refrescá esa pestaña (F5) y volvé a intentar.";
    case "api-error": {
      // One closing period, whether or not the detail arrived with one.
      const clean = (detail ?? "").trim().replace(/\.+$/, "");
      return `No pude leer las tarjetas: ${clean.length > 0 ? clean : UNKNOWN_DETAIL}.`;
    }
  }
}

export interface RefreshOptions {
  /** Ignore a cache younger than 24 h and go to the bank now. */
  force: boolean;
  /** The bank to read; each provider has its own cache file. */
  provider: ProviderDefinition;
}

export async function refresh(opts: RefreshOptions): Promise<RefreshResult> {
  const startedAt = new Date();
  const providerId: ProviderId = opts.provider.id;

  // A non-forced refresh spends no network while the cache is younger than 24 h.
  if (!opts.force) {
    const cache = await readCache(providerId);
    if (cache !== null && hoursSince(cache.refreshedAt, startedAt) < FRESH_HOURS) {
      return { ok: true, cards: cache.cards, source: cache.source, hasLiveSession: null };
    }
  }

  // The only way in: the session the user already has open in ego lite, read inside its page.
  const read = await readCards(opts.provider);

  if (read.reason !== "ok") {
    const message = reasonMessage(read.reason, read.error);
    // A rejection from the bank means the round did reach it, unlike a missing tab or a dead token.
    const reachedApi = read.reason === "api-unauthorized" || read.reason === "api-error";
    await recordError(message);
    return { ok: false, error: message, hasLiveSession: reachedApi };
  }

  const source: RefreshSource = "browser-session";
  const cards = read.cards;
  const cache: CacheFile = {
    version: 1,
    refreshedAt: new Date().toISOString(),
    source,
    cards,
  };
  await writeCache(providerId, cache);
  await recordError(null);
  return { ok: true, cards, source, hasLiveSession: true };
}
