/**
 * Santander Argentina as a provider.
 *
 * Everything the bank itself dictates lives here: the login URL, the form selectors, the phrase that
 * means "somebody else is logged in", and the in-page read. Nothing else in the plugin knows about
 * Santander, so another bank is a new module with the same shape plus one entry in `registry.ts`.
 *
 * The ego-browser script cannot import TypeScript, so the read exists twice on purpose: once as the
 * script source `page-reads.ts` injects, which is what actually runs in the page, and once as the
 * typed `readInPage()` behind the provider boundary. `scripts/check-providers.mjs` drives both
 * against the same page fixtures and fails if they disagree, so the two copies cannot drift apart
 * silently.
 */

import { pageReadsSource } from "../core/page-reads.js";
import { emptyCounts, errorDetail } from "../core/santander.js";
import type {
  ProviderDefinition,
  ProviderId,
  ProviderPage,
  ReadResult,
} from "../core/types.js";

export const SANTANDER_ID: ProviderId = "santander";
export const SANTANDER_NAME = "Santander";
export const SANTANDER_LOGIN_URL = "https://www2.personas.santander.com.ar/obp-webapp/angular/#!/login";

/** The selectors of the bank's own login form. */
export const SANTANDER_SELECTORS = {
  userField: "#datosusuario",
  passwordField: "#clave",
  /** Reveals the full form when the profile remembers a user. */
  changeUser: 'loc=role:button[name="Cambiar Usuario"]',
  submit: 'loc=role:button[name="Ingresar"]',
} as const;

/**
 * The bank's exact words when the single session slot is taken. The collector only classifies it:
 * closing the session that is open is the user's decision, never the plugin's.
 */
export const SANTANDER_SESSION_BUSY_PHRASE = "finalizar la sesión del usuario anterior";

const CARDS_PATH = "/obp-servicios/bff/cards/cards";
const ACCEPT = "application/json, text/plain, */*";
/** Same bound the injected script uses for one read. */
const READ_TIMEOUT_MS = 15_000;
const MAX_CREDIT_CARDS = 6;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** ARS entry of `currentBalance`; any other currency is ignored, exactly like the page script. */
function arsBalance(value: unknown): number | null {
  if (!Array.isArray(value)) {
    return null;
  }
  for (const entry of value) {
    const balance = asRecord(entry);
    if (balance === null) {
      continue;
    }
    if (balance.currency === "ARS") {
      return asNumber(balance.value);
    }
  }
  return null;
}

interface JsonAnswer {
  status: number;
  body: unknown;
}

/**
 * One bank request from inside the page. The token travels raw in `Authorization` (no `Bearer`, no
 * CSRF), and always from the tab: from Node the bank answers 401 to the same token.
 */
async function getJson(page: ProviderPage, token: string, target: string): Promise<JsonAnswer> {
  const response = await page.fetch(target, {
    headers: { Accept: ACCEPT, Authorization: token },
    timeout: READ_TIMEOUT_MS,
  });
  const status = typeof response.status === "number" ? response.status : 0;

  let body: unknown = null;
  try {
    if (typeof response.json === "function") {
      body = await response.json();
    } else if (typeof response.text === "function") {
      body = JSON.parse(await response.text());
    } else if (typeof response.body === "string" && response.body.length > 0) {
      // ego-browser's page.fetch() resolves to a decoded text body, not a fetch Response.
      body = JSON.parse(response.body);
    }
  } catch {
    body = null;
  }
  return { status, body };
}

/**
 * The provider's read as typed code: borrows the tab's own token and asks the bank for the cards
 * and, one by one, their limits. It never leaves the page and never returns the token.
 */
export async function readInPage(page: ProviderPage): Promise<ReadResult> {
  // The page script decides freshness before reading (session.ts / the collector); here the only
  // thing worth stopping for is a tab that holds no session at all.
  const borrowed = await page.evaluate(() => sessionStorage.getItem("jwt"));
  const token = typeof borrowed === "string" ? borrowed : "";
  if (token.length === 0) {
    return { reason: "no-token", cards: [], counts: emptyCounts(), error: null };
  }

  const counts = { credit: 0, fetched: 0 };
  const list = await getJson(page, token, CARDS_PATH);
  if (list.status === 401) {
    return { reason: "api-unauthorized", cards: [], counts, error: null };
  }
  if (list.status >= 400) {
    return { reason: "api-error", cards: [], counts, error: errorDetail(`http-${list.status}`) };
  }
  const body = asRecord(list.body);
  if (body === null) {
    return { reason: "api-error", cards: [], counts, error: errorDetail("cards-unreadable") };
  }

  const raw = Array.isArray(body.cards) ? body.cards : [];
  const credit: Record<string, unknown>[] = [];
  for (const entry of raw) {
    const card = asRecord(entry);
    if (card === null) {
      continue;
    }
    if (card.isDebit === false && card.enabled === true) {
      credit.push(card);
    }
  }
  counts.credit = credit.length;

  const cards: ReadResult["cards"] = [];
  let code: string | null = null;
  for (const card of credit.slice(0, MAX_CREDIT_CARDS)) {
    const id = asString(card.id);
    const idHash = asString(card.idHash);
    const limits = await getJson(
      page,
      token,
      `${CARDS_PATH}/${encodeURIComponent(id)}/limits?idHash=${encodeURIComponent(idHash)}`
    );
    // A dead token fails the whole round: asking for the next card would only repeat the 401.
    if (limits.status === 401) {
      counts.fetched = cards.length;
      return { reason: "api-unauthorized", cards, counts, error: null };
    }
    if (limits.status >= 400) {
      code = `http-${limits.status}`;
      continue;
    }
    const limitsBody = asRecord(limits.body);
    if (limitsBody === null) {
      code = "limits-unreadable";
      continue;
    }
    const lastFour = asString(card.lastFourNumbers);
    const brand = asString(card.brand);
    cards.push({
      cardId: id,
      idHash,
      label: `${brand} ${lastFour}`.trim(),
      lastFour,
      brand,
      closingDate: asString(limitsBody.statementClosingDate),
      dueDate: asString(limitsBody.paymentDueDate),
      balanceArs: arsBalance(limitsBody.currentBalance),
    });
  }
  counts.fetched = cards.length;

  // An empty result would be written as an empty cache and hide a real answer: report it instead.
  if (cards.length === 0) {
    return { reason: "api-error", cards: [], counts, error: errorDetail(code ?? "no-credit-cards") };
  }
  return { reason: "ok", cards, counts, error: errorDetail(code) };
}

/**
 * The login flow as ego-browser script source, shared by the startup collector and the
 * development-only diagnostic in `core/login.ts`. It fills the form, submits it and classifies a
 * rejection; it never clicks the bank's offer to close somebody else's session.
 */
function loginSource(): string {
  const { userField, passwordField, changeUser, submit } = SANTANDER_SELECTORS;

  return `const LOGIN_URL = "${SANTANDER_LOGIN_URL}";
const BUSY_PHRASE = "${SANTANDER_SESSION_BUSY_PHRASE}";

async function readToken(page) {
  const value = await page.evaluate(function () {
    return sessionStorage.getItem("jwt");
  });
  return value ? String(value) : null;
}

// A fixed number of polls instead of a wall clock, so the round stays deterministic.
async function waitForToken(page, attempts, pollMs) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await readToken(page);
    if (value) return value;
    if (attempt + 1 < attempts) await page.waitForTimeout(pollMs);
  }
  return null;
}

/** Selector of the user field, resolved at run time: the id is the anchor of the form. */
async function userFieldSelector(page) {
  return page.evaluate(function () {
    return document.querySelector("${userField}") ? "${userField}" : null;
  });
}

async function fillLogin(page, credentials) {
  // The form has two shapes on the same route: password-only when the profile remembers a user,
  // and the full form. "Cambiar Usuario" always reveals the full one, so it is the stable anchor.
  let userSelector = await userFieldSelector(page);
  if (!userSelector) {
    await page.click('${changeUser}');
    await page.waitForSelector("${userField}", { timeout: 20000 });
    userSelector = "${userField}";
  }
  await page.fill(userSelector, credentials.usuario);
  await page.fill("${passwordField}", credentials.clave);
}

async function submitLogin(page) {
  await page.click('${submit}');
}

async function waitForLoginForm(page) {
  await page.waitForSelector("${passwordField}", { timeout: 30000 });
}

async function visibleText(page) {
  return page.evaluate(function () {
    return (document.body.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 400);
  });
}

// The bank's three rejections, told apart by its own words. "session-busy" is never an invitation:
// it is reported and the user's session is left exactly as it was.
function classify(text) {
  const lower = String(text || "").toLowerCase();
  if (lower.indexOf(BUSY_PHRASE) >= 0) return "session-busy";
  if (lower.indexOf("incorrect") >= 0 || lower.indexOf("inválid") >= 0) return "bad-credentials";
  return "login-failed";
}
`;
}

/**
 * The collector's step for Santander: open the login page, fill the bank's own form, submit it, wait
 * for the token and read the cards with it. It never clicks the bank's offer to close another
 * session.
 */
function collectorBodySource(): string {
  return `  await page.goto(LOGIN_URL);
  await waitForLoginForm(page);
  await fillLogin(page, CREDENTIALS);
  await submitLogin(page);
  const token = await waitForToken(page, TOKEN_POLLS, POLL_MS);
  if (!token) {
    reason = classify(await visibleText(page));
  } else {
    const read = await readInPage(page, token);
    reason = read.reason;
    cards = read.cards;
    counts = read.counts;
    error = read.error;
  }`;
}

export const santander: ProviderDefinition = {
  id: SANTANDER_ID,
  name: SANTANDER_NAME,
  loginUrl: SANTANDER_LOGIN_URL,
  requiresCredentials: true,
  readInPage,
  pageReadsSource,
  loginSource,
  collectorBodySource,
};
