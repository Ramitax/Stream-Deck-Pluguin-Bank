/**
 * Plugin entry point.
 *
 * At startup it only registers the action and connects: if a cache exists the keys draw it with no
 * network at all. The plugin never opens a browser and never touches a bank session; the only thing
 * that reaches the bank is the startup collector, spawned on demand.
 *
 * The inspector speaks providers: `get-cards` and `refresh` carry the selected provider, the payload
 * lists every registered bank and each card says which bank it belongs to.
 *
 * Credentials are per bank too: each bank has its own DPAPI blob, the credential messages say which
 * bank they act on, and the payload lists the banks that need a credential along with whether this
 * machine already has one.
 */

import streamDeck from "@elgato/streamdeck";

import { CardKey } from "./actions/card-key.js";
import { ageDays, isStale, readCache, readState } from "./core/cache.js";
import { runCollectorProcess } from "./core/collector-process.js";
import { clearCredentials, hasCredentials, saveCredentials } from "./core/credentials.js";
import type { CardDates, ProviderId, RefreshState } from "./core/types.js";
import { DEFAULT_PROVIDER_ID, getProvider, isProviderId, listCredentialProviders, listProviders } from "./providers/registry.js";

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * The provider a message is about: the selected one, or Santander when the panel has not picked one
 * yet (an inspector opened before its settings arrive, or an instance saved by an older build).
 */
function providerFrom(payload: Record<string, unknown>): ProviderId {
  const raw = payload.provider;
  return isProviderId(raw) ? raw : DEFAULT_PROVIDER_ID;
}

/** Display name of a bank, falling back to its id when it is not registered. */
function providerName(provider: ProviderId): string {
  return getProvider(provider)?.name ?? provider;
}

/**
 * The banks that need a stored credential, with whether this machine already has one. The inspector
 * renders its own "Credenciales de" selector from this list, so it never asks for a secret for a
 * bank that does not use one (MercadoPago).
 */
async function credentialsProviders() {
  return Promise.all(
    listCredentialProviders().map(async (provider) => ({
      id: provider.id,
      name: provider.name,
      has: await hasCredentials(provider.id),
    }))
  );
}

/** Only what the inspector needs; the bank's raw payload never leaves the plugin. */
function inspectorCard(card: CardDates, provider: ProviderId) {
  return {
    provider,
    cardId: card.cardId,
    label: card.label,
    lastFour: card.lastFour,
    brand: card.brand,
    closingDate: card.closingDate,
    dueDate: card.dueDate,
    balanceArs: card.balanceArs,
  };
}

/**
 * Everything the inspector needs for its status block, for one provider.
 *
 * There is no ego round and no bank call here: the status line comes from the startup collector's
 * last outcome, which the collector records in `state.json`. `fallback` is only used when the
 * collector never recorded anything, for instance because it could not start at all.
 */
async function cardsPayload(provider: ProviderId, fallback: string | null = null) {
  const cache = await readCache(provider);
  const state = await readState();
  const now = new Date();
  const age = cache === null ? null : ageDays(cache.refreshedAt, now);

  return {
    type: "cards",
    provider,
    providers: listProviders(),
    cards: cache === null ? [] : cache.cards.map((card) => inspectorCard(card, provider)),
    refreshedAt: cache?.refreshedAt ?? null,
    ageDays: age !== null && Number.isFinite(age) ? age : null,
    stale: isStale(cache, now),
    lastError: state.lastError,
    hasCredentials: await hasCredentials(provider),
    credentialsProviders: await credentialsProviders(),
    collector: {
      at: state.lastCollectorAt,
      result: state.lastCollectorResult,
      message: state.lastCollectorMessage,
    },
    message: collectorLine(state) ?? (state.lastCollectorMessage === null ? fallback : null),
  };
}

/**
 * The collector's last outcome as one status line. It is left out when the collector's own message
 * is already shown as "Último error", so the panel never repeats the same sentence.
 */
function collectorLine(state: RefreshState): string | null {
  if (state.lastCollectorMessage === null || state.lastCollectorMessage === state.lastError) {
    return null;
  }
  return `Recolector: ${state.lastCollectorMessage}`;
}

/**
 * Answers the inspector about one bank's credential state, after a save, a clear or a failed save.
 * The reply names its provider and carries the per-bank list again, so the selector's saved marks
 * never contradict the form.
 */
async function credentialsReply(
  provider: ProviderId,
  ok: boolean,
  has: boolean,
  message: string
): Promise<void> {
  await streamDeck.ui.sendToPropertyInspector({
    type: "credentials",
    provider,
    ok,
    hasCredentials: has,
    credentialsProviders: await credentialsProviders(),
    message,
  });
}

async function saveCredentialsFromInspector(
  payload: Record<string, unknown>,
  provider: ProviderId
): Promise<void> {
  const dni = asString(payload.dni).trim();
  const usuario = asString(payload.usuario).trim();
  const clave = asString(payload.clave);
  const bank = providerName(provider);

  // The credential form asks for user and password: the DNI is kept only for older saved entries.
  if (usuario.length === 0 || clave.length === 0) {
    await credentialsReply(provider, false, await hasCredentials(provider), "Completá usuario y clave.");
    return;
  }

  try {
    await saveCredentials(provider, { dni, usuario, clave });
    streamDeck.logger.info(`Credenciales de ${bank} guardadas con DPAPI.`);
    await credentialsReply(provider, true, true, `Credenciales de ${bank} guardadas.`);
  } catch (error) {
    streamDeck.logger.error(
      `No se pudieron guardar las credenciales de ${bank}: ${error instanceof Error ? error.message : "error desconocido"}`
    );
    await credentialsReply(
      provider,
      false,
      await hasCredentials(provider),
      `No se pudieron guardar las credenciales de ${bank}.`
    );
  }
}

/**
 * Answers the inspector after running the collector. The plugin never borrows a session: it spawns
 * `bin/collector.js --provider <id>`, waits for it without blocking the inspector, and re-reads the
 * cache the collector wrote. The reply carries the collector's own outcome.
 */
async function refreshAndReply(provider: ProviderId): Promise<void> {
  const run = await runCollectorProcess(provider);
  if (!run.ok) {
    streamDeck.logger.warn(
      `La recolección pedida desde la interfaz (${provider}) no escribió la caché (código ${run.code ?? "desconocido"}${run.timedOut ? ", timeout" : ""}).`
    );
  }
  await streamDeck.ui.sendToPropertyInspector(
    await cardsPayload(provider, run.ok ? null : "No se pudo ejecutar el recolector.")
  );
}

async function handleInspectorMessage(rawPayload: unknown): Promise<void> {
  const payload = asRecord(rawPayload);
  const type = asString(payload.type);

  // Log the message kind only: the payload may carry the password.
  streamDeck.logger.info(`Mensaje de la interfaz: ${type}`);

  switch (type) {
    case "get-cards": {
      // Cache and state only: opening the inspector never rounds ego lite and never touches the bank.
      await streamDeck.ui.sendToPropertyInspector(await cardsPayload(providerFrom(payload)));
      return;
    }

    case "refresh":
      // The collector is the only thing that logs in, and it logs in for the selected bank.
      await refreshAndReply(providerFrom(payload));
      return;

    case "save-credentials":
      await saveCredentialsFromInspector(payload, providerFrom(payload));
      return;

    case "clear-credentials": {
      // Only this bank's blob is emptied: another bank's credential stays exactly as it was.
      const provider = providerFrom(payload);
      const bank = providerName(provider);
      await clearCredentials(provider);
      streamDeck.logger.info(`Credenciales de ${bank} borradas.`);
      await credentialsReply(provider, true, false, `Credenciales de ${bank} borradas.`);
      return;
    }

    default:
      streamDeck.logger.warn(`Mensaje de la interfaz desconocido: ${type.length > 0 ? type : "(sin tipo)"}`);
  }
}

streamDeck.actions.registerAction(new CardKey());

streamDeck.ui.onSendToPlugin((ev) => {
  void handleInspectorMessage(ev.payload).catch((error: unknown) => {
    streamDeck.logger.error(
      `Error manejando un mensaje de la interfaz: ${error instanceof Error ? error.message : "error desconocido"}`
    );
  });
});

await streamDeck.connect();

const registered = listProviders();
streamDeck.logger.info(`Bancos disponibles: ${registered.map((entry) => entry.name).join(", ")}.`);

const cache = await readCache(DEFAULT_PROVIDER_ID);
streamDeck.logger.info(
  cache === null
    ? "Arranque sin cache: las teclas muestran 'sin datos' hasta la primera actualización."
    : `Arranque con cache de ${cache.cards.length} tarjeta(s) del ${cache.refreshedAt}; sin red.`
);
