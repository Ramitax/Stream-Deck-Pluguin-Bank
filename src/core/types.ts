/** Shapes the plugin stores and hands to its own UI. */

export interface CardDates {
  cardId: string;
  idHash: string;
  /** Human label for the key and the dropdown, e.g. "VISA 4242". */
  label: string;
  lastFour: string;
  brand: string;
  /** `statementClosingDate`, ISO yyyy-mm-dd. */
  closingDate: string;
  /** `paymentDueDate`, ISO yyyy-mm-dd. */
  dueDate: string;
  /** ARS balance of the current statement, when the service reports it. */
  balanceArs: number | null;
}

export type RefreshSource = "browser-session" | "login" | "manual";

export interface CacheFile {
  version: 1;
  refreshedAt: string;
  source: RefreshSource;
  cards: CardDates[];
}

/** What `state.json` remembers: the login guard, the last error and the last collector outcome. */
export interface RefreshState {
  lastLoginAttemptAt: string | null;
  lastLoginResult: "ok" | "failed" | null;
  lastError: string | null;
  /** Last startup-collector run: when it ran, how it ended, and the sentence the panel shows. */
  lastCollectorAt: string | null;
  lastCollectorResult: CollectorResultCode | null;
  lastCollectorMessage: string | null;
}

/**
 * Every way the startup collector can end. `ok` and the `api-*`/`ego-*` codes are shared with the
 * borrowed-session read; the login outcomes are the collector's own.
 */
export const COLLECTOR_RESULTS = [
  "ok",
  "no-credentials",
  "session-busy",
  "bad-credentials",
  "login-failed",
  "no-tab",
  "no-token",
  "no-session",
  "stale",
  "ego-error",
  "api-unauthorized",
  "api-error",
] as const;

export type CollectorResultCode = (typeof COLLECTOR_RESULTS)[number];

export interface Credentials {
  dni: string;
  usuario: string;
  clave: string;
}

// --- providers ---------------------------------------------------------------------------

/**
 * Banks this plugin can show cards for. Adding one is a new module under `src/providers/` plus one
 * entry in `src/providers/registry.ts`; nothing else changes.
 */
export type ProviderId = "santander" | "mercadopago";

/** Every way a read round can end. Shared by every provider. */
export type ReadReason =
  | "ok"
  | "no-tab"
  | "no-token"
  | "no-session"
  | "stale"
  | "ego-error"
  | "api-unauthorized"
  | "api-error";

export interface ReadCounts {
  /** Credit cards (`isDebit === false && enabled === true`) the listing reported. */
  credit: number;
  /** How many of them were read successfully. */
  fetched: number;
}

export interface ReadResult {
  reason: ReadReason;
  cards: CardDates[];
  counts: ReadCounts;
  /** Detail for `api-error`, Spanish and without a trailing period. Never a token. */
  error: string | null;
}

/** What `page.fetch` resolves to inside ego-browser, plus what a fetch Response would answer. */
export interface ProviderFetchResponse {
  status?: number;
  /** ego-browser decodes the payload as text and exposes it here. */
  body?: string;
  json?(): Promise<unknown>;
  text?(): Promise<string>;
}

/** What a provider's in-page read passes to `page.fetch` (ego-browser's own signature). */
export type ProviderFetchInit = {
  headers: Record<string, string>;
  timeout: number;
};

/**
 * The page handle a provider read needs: ego-browser's `page` inside the tab, or a test double.
 * `evaluate` is how the read gets the session token the tab holds; `fetch` is how it asks the bank
 * from inside that tab. Written as properties so a type declaration never looks like a Node-side
 * network call.
 */
export interface ProviderPage {
  evaluate: <T>(fn: () => T) => Promise<T>;
  fetch: (target: string, init: ProviderFetchInit) => Promise<ProviderFetchResponse>;
}

/**
 * One bank: how to log in and how to read its cards from inside its own page.
 *
 * `readInPage` is the typed read every caller can rely on. The ego-browser script cannot import
 * TypeScript, so the same read also exists as script source (`pageReadsSource` and `loginSource`),
 * which is what actually runs in the page; `scripts/check-providers.mjs` drives both against the
 * same fixtures and fails if they disagree.
 */
export interface ProviderDefinition {
  id: ProviderId;
  name: string;
  loginUrl: string;
  /**
   * Whether the collector needs a stored credential for this bank. Santander's login form does;
   * MercadoPago keeps its session in the browser's cookies, so it needs none. A provider without
   * credentials never has one loaded and never embeds one in its script.
   */
  requiresCredentials?: boolean;
  /** Reads the cards inside the page. */
  readInPage(page: ProviderPage): Promise<ReadResult>;
  /** The same read as ego-browser script source: it defines `readInPage(page, token)`. */
  pageReadsSource(): string;
  /**
   * The provider's bootstrap source, shared by the collector and the development diagnostic: the
   * login form flow for a bank that has one, or the constants and helpers its home read needs. It
   * must define `LOGIN_URL`.
   */
  loginSource(): string;
  /**
   * The collector's step once its own page exists, as ego-browser script source. It runs with
   * `page` in scope and must set `reason`, `cards`, `counts` and `error`. A bank with a login form
   * fills and submits it here; MercadoPago only opens its home and reads it.
   */
  collectorBodySource(): string;
}

/**
 * What the property inspector lists under "Banco". A type alias (not an interface) so it keeps an
 * implicit index signature and can travel through the SDK's `JsonValue` payload.
 */
export type ProviderEntry = {
  /** A registered provider id, or the id of a bank that is named but not served yet. */
  id: string;
  name: string;
  /** False for a named bank with no definition yet: shown in the inspector, not selectable. */
  available?: boolean;
};
