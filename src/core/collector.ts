/**
 * The startup collector.
 *
 * This is the only place in the plugin that logs in. At Windows logon it opens its own ego lite
 * TaskSpace, fills the bank's form, waits for `sessionStorage.jwt`, reads the cards inside that page
 * and writes the cache the Stream Deck plugin reads. The plugin itself never opens a browser and
 * never touches a session, so it cannot collide with the user's own banking: the bank allows one
 * session per user.
 *
 * The round is assembled from a `ProviderDefinition`. The login URL, the form fields, the rejection
 * phrases and the in-page read come from the provider module, while the shell below (its own space,
 * the single login, the cache write) is provider-agnostic.
 *
 * Two rules are load-bearing:
 *  - the collector creates its own space, never one of the user's, and finishes it in a `finally`;
 *  - when the bank answers "finalizar la sesión del usuario anterior" the collector reports
 *    `session-busy` and does not accept that offer. Closing the previous session is the user's
 *    decision, never the plugin's.
 *
 * `runCollector()` takes its round as an option so `scripts/check-collector.mjs` can prove the
 * `session-busy` path without a browser, a token or the bank.
 */

import { cacheFileFor } from "./paths.js";
import { readState, writeCache, writeState } from "./cache.js";
import { loadCredentials } from "./credentials.js";
import { emptyCounts, parseReadPayload } from "./santander.js";
import { lastJsonLine, runEgo, runOutput } from "./session.js";
import type {
  CardDates,
  CollectorResultCode,
  Credentials,
  ProviderDefinition,
  ProviderId,
  ReadCounts,
} from "./types.js";
import { DEFAULT_PROVIDER_ID, resolveProvider } from "../providers/registry.js";

/**
 * Login (45 polls) plus up to six in-page reads and ego lite's own startup. Kept below the
 * plugin's 180 s spawn cap so the collector can report its own outcome before being killed.
 */
const COLLECTOR_TIMEOUT_MS = 170_000;
const TOKEN_POLLS = 45;
const POLL_MS = 1_000;

/** Reasons the page itself can report when no token appeared. */
const PAGE_LOGIN_REASONS: readonly CollectorResultCode[] = [
  "session-busy",
  "bad-credentials",
  "login-failed",
];

/**
 * The source ego-browser runs. Credentials travel base64-encoded inside the script, never in argv,
 * which every process can read, and the logout offer is only ever classified, never clicked.
 *
 * A provider that does not need credentials gets no credential line at all, so no secret can be
 * embedded for a bank that never asked for one. The step between "own page exists" and "hand the
 * outcome back" comes from the provider itself.
 */
export function collectorScript(provider: ProviderDefinition, credentials: Credentials | null): string {
  const needsCredentials = provider.requiresCredentials !== false;
  const credentialsNote = needsCredentials
    ? "// Credentials travel base64-encoded inside this script, never in argv. The password is never printed."
    : "// This bank uses no credential: the round only reads its page with the session already open.";
  const credentialsLine =
    needsCredentials && credentials !== null
      ? `const CREDENTIALS = JSON.parse(Buffer.from("${Buffer.from(JSON.stringify(credentials), "utf8").toString("base64")}", "base64").toString("utf8"));\n`
      : "";

  return `// Startup collector for the Santander Cards plugin.
${credentialsNote}
// Opens its own space, logs in, reads the cards inside the page and always closes the space.
${credentialsLine}const TOKEN_POLLS = ${TOKEN_POLLS};
const POLL_MS = ${POLL_MS};

${provider.loginSource()}
${provider.pageReadsSource()}

function emit(value) {
  process.stdout.write(JSON.stringify(value) + "\\n");
}

let reason = "ego-error";
let cards = [];
let counts = { credit: 0, fetched: 0 };
let error = null;
let task = null;

try {
  // A space of the collector's own, never one of the user's: the bank's single session slot is why
  // this split exists.
  task = await createTaskSpace("${provider.id}-collector-" + Date.now());
  const page = task.page("p1");
${provider.collectorBodySource()}
} catch (roundError) {
  reason = "ego-error";
  error = "collector-failed";
} finally {
  if (task !== null) {
    try {
      await task.finish({ keep: [] });
    } catch (finishError) {
      // The round is over either way; a space that cannot be finished is not worth failing for.
    }
  }
}

// The token never leaves the page, same as in the borrowed-session round.
emit({ reason: reason, cards: cards, counts: counts, error: error });`;
}

export interface CollectorOutcome {
  /** True only when the cache was written. */
  ok: boolean;
  /** Which bank's cache this outcome is about. */
  provider: ProviderId;
  reason: CollectorResultCode;
  cards: CardDates[];
  counts: ReadCounts;
  /** Spanish sentence for the panel (a partial-read detail when `ok` is true). */
  error: string | null;
  cachePath: string;
}

export type CollectorRunner = (script: string) => Promise<Record<string, unknown> | null>;

export interface CollectorRunOptions {
  /** The bank to collect; defaults to the registry's default provider (`santander`). */
  providerId?: string;
  /** Injected by the check so no DPAPI round is needed; `undefined` loads the stored credential. */
  credentials?: Credentials | null;
  /** Injected by the check to prove a round's outcome without ego lite or the bank. */
  run?: CollectorRunner;
  now?: () => Date;
}

/**
 * One sentence per outcome. `session-busy` says what happened and never suggests finishing somebody
 * else's session on the user's behalf.
 */
export function collectorMessage(reason: CollectorResultCode, detail: string | null): string {
  switch (reason) {
    case "ok":
      return "Datos actualizados.";
    case "no-credentials":
      return "No hay una credencial guardada. Cargá usuario y clave en la interfaz del plugin.";
    case "session-busy":
      return "Santander tiene otra sesión de Online Banking abierta. Cerrá esa sesión en el banco y volvé a intentar; el recolector no cierra sesiones ajenas.";
    case "bad-credentials":
      return "Santander rechazó el usuario o la clave. Revisá la credencial guardada en la interfaz.";
    case "login-failed":
      return "Santander no abrió la sesión. Probá de nuevo más tarde.";
    case "ego-error":
      return "El recolector no pudo completar la ronda en ego lite. Verificá que ego lite esté instalado y volvé a intentar.";
    case "no-tab":
      return "El recolector no pudo abrir su propia pestaña en Santander.";
    case "no-token":
      return "El recolector no encontró una sesión en su propia pestaña.";
    case "no-session":
      return "No hay una sesión abierta en el sitio del banco. Iniciá sesión en el navegador y volvé a intentar.";
    case "stale":
      return "La sesión que abrió el recolector estaba vencida.";
    case "api-unauthorized":
      return "Santander rechazó la sesión que abrió el recolector.";
    case "api-error": {
      // One closing period, whether or not the detail arrived with one.
      const clean = (detail ?? "").trim().replace(/\.+$/, "");
      return `No pude leer las tarjetas: ${clean.length > 0 ? clean : "error desconocido"}.`;
    }
  }
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface ParsedCollectorPayload {
  reason: CollectorResultCode;
  cards: CardDates[];
  counts: ReadCounts;
  error: string | null;
}

/**
 * The collector accepts the read reasons plus its three login outcomes. Everything else is handed
 * to the one payload parser the borrowed-session round already uses, so a card is mapped once.
 */
function parseCollectorPayload(payload: Record<string, unknown>): ParsedCollectorPayload {
  const reported = asString(payload.reason);
  if (PAGE_LOGIN_REASONS.includes(reported as CollectorResultCode)) {
    return {
      reason: reported as CollectorResultCode,
      cards: [],
      counts: emptyCounts(),
      error: null,
    };
  }
  const read = parseReadPayload(payload);
  return { reason: read.reason, cards: read.cards, counts: read.counts, error: read.error };
}

async function runEgoRound(script: string): Promise<Record<string, unknown> | null> {
  const run = await runEgo(script, COLLECTOR_TIMEOUT_MS);
  if (!run.ok) {
    return null;
  }
  return lastJsonLine(runOutput(run));
}

async function recordOutcome(
  reason: CollectorResultCode,
  message: string,
  wroteCache: boolean,
  at: Date
): Promise<void> {
  const state = await readState();
  await writeState({
    ...state,
    // A failed collection leaves the cache alone, so its message is the current error; a written
    // cache clears the previous one.
    lastError: wroteCache ? null : message,
    lastCollectorAt: at.toISOString(),
    lastCollectorResult: reason,
    lastCollectorMessage: message,
  });
}

/**
 * Runs one collector round and writes the cache only when cards were read. Every other outcome,
 * `session-busy` included, leaves an existing cache byte for byte untouched.
 *
 * The provider decides which cache file: `cache-<provider>.json`, so collecting one bank never
 * rewrites another bank's dates.
 */
export async function runCollector(options: CollectorRunOptions = {}): Promise<CollectorOutcome> {
  const now = options.now ?? (() => new Date());
  const provider = resolveProvider(options.providerId ?? DEFAULT_PROVIDER_ID);
  const cachePath = cacheFileFor(provider.id);
  // A bank that keeps its session in cookies (MercadoPago) never loads a credential: skipping the
  // load keeps the secret out of a round that has no use for it. Only this bank's own blob is read,
  // so collecting one bank can never read another bank's secret.
  const needsCredentials = provider.requiresCredentials !== false;
  const credentials = needsCredentials
    ? options.credentials === undefined
      ? await loadCredentials(provider.id)
      : options.credentials
    : null;

  if (needsCredentials && credentials === null) {
    const message = collectorMessage("no-credentials", null);
    await recordOutcome("no-credentials", message, false, now());
    return {
      ok: false,
      provider: provider.id,
      reason: "no-credentials",
      cards: [],
      counts: emptyCounts(),
      error: message,
      cachePath,
    };
  }

  const runner = options.run ?? runEgoRound;
  const payload = await runner(collectorScript(provider, credentials));
  const parsed = parseCollectorPayload(payload ?? {});
  const wroteCache = parsed.reason === "ok" && parsed.cards.length > 0;
  const message = wroteCache
    ? parsed.error === null
      ? "Datos actualizados."
      : `Datos actualizados con avisos: ${parsed.error}.`
    : collectorMessage(parsed.reason, parsed.error);
  const at = now();

  if (wroteCache) {
    await writeCache(provider.id, {
      version: 1,
      refreshedAt: at.toISOString(),
      source: "login",
      cards: parsed.cards,
    });
  }
  await recordOutcome(parsed.reason, message, wroteCache, at);

  return {
    ok: wroteCache,
    provider: provider.id,
    reason: parsed.reason,
    cards: parsed.cards,
    counts: parsed.counts,
    error: wroteCache ? parsed.error : message,
    cachePath,
  };
}

/** A provider id that is not registered: a usage error, never a bank answer. */
export function unknownProviderMessage(id: string): string {
  return `No hay un proveedor registrado para "${id}". Usá --provider ${DEFAULT_PROVIDER_ID}.`;
}
