/**
 * MercadoPago Argentina as a provider.
 *
 * Its contract differs from Santander's in every layer:
 *  - the session lives in persistent cookies (`orguserid`, `_mldataSessionId`, ...). There is no
 *    token in `sessionStorage` or `localStorage`, so nothing is borrowed and nothing is logged in;
 *  - the card data is embedded in the HTML of `https://www.mercadopago.com.ar/home`, not behind an
 *    XHR (the seven XHRs of the home are telemetry), so the read parses the page itself;
 *  - there is no due date anywhere in the page: `vencim*`, `due_date`, `next_due` and
 *    `payment_due` appear zero times. `dueDate` is empty on purpose and the key shows a dash for V;
 *  - the home publishes one credit card, so the read returns one entry with a fixed id.
 *
 * The ego-browser script cannot import TypeScript, so the read exists twice on purpose: once as the
 * script source `pageReadsSource()` injects and once as the typed `readInPage()` behind the provider
 * boundary. `scripts/check-mercadopago.mjs` drives both against the same fixtures and fails if they
 * disagree.
 */

import { emptyCounts } from "../core/santander.js";
import type {
  ProviderDefinition,
  ProviderId,
  ProviderPage,
  ReadResult,
} from "../core/types.js";

export const MERCADOPAGO_ID: ProviderId = "mercadopago";
export const MERCADOPAGO_NAME = "MercadoPago";
export const MERCADOPAGO_LOGIN_URL = "https://www.mercadopago.com.ar/home";

/** The single credit card the home publishes; there is no listing endpoint behind it. */
export const MERCADOPAGO_CARD_ID = "mercadopago-credit";
export const MERCADOPAGO_LABEL = "MERCADO PAGO";
export const MERCADOPAGO_BRAND = "MP";

/** Spanish month abbreviations used by the home, e.g. "27/dic". */
const MONTHS: Readonly<Record<string, number>> = {
  ene: 1,
  feb: 2,
  mar: 3,
  abr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  ago: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dic: 12,
};

const DAY_MS = 86_400_000;
/** A closing date further in the past than this belongs to the next cycle. */
const PAST_DAYS_LIMIT = 60;

/** Spanish detail for a home that is logged in but does not publish a closing date. */
const CLOSING_UNREADABLE = "no se pudo leer la fecha de cierre en la página";

interface HomeSnapshot {
  /** `document.body.innerText`, the text the user sees. */
  text: string;
  /** The preloaded payload (`__NEXT_DATA__`-style), or the whole document as a fallback. */
  html: string;
}

/** The payload escapes the slash of "27\/dic"; the visible text does not. */
function normalize(value: string): string {
  return value.replace(/\\/g, "").replace(/\s+/g, " ").trim();
}

/** Today's calendar date at Argentina's time zone (UTC-3, no DST). */
function argentinaToday(now: Date): Date {
  let year = now.getUTCFullYear();
  let month = now.getUTCMonth() + 1;
  let day = now.getUTCDate();
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Argentina/Buenos_Aires",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    for (const part of parts) {
      if (part.type === "year") {
        year = Number(part.value);
      } else if (part.type === "month") {
        month = Number(part.value);
      } else if (part.type === "day") {
        day = Number(part.value);
      }
    }
  } catch {
    // Argentina is UTC-3, so the UTC date is at most one day ahead: good enough as a fallback.
  }
  return new Date(Date.UTC(year, month - 1, day));
}

function closingMatch(value: string): { day: number; month: number } | null {
  const match = /Cierra el (\d{1,2})\s*[/]\s*([a-zA-Z]{3})/.exec(normalize(value));
  if (match === null) {
    return null;
  }
  const day = Number.parseInt(match[1] ?? "", 10);
  const month = MONTHS[(match[2] ?? "").toLowerCase()];
  if (!Number.isFinite(day) || month === undefined) {
    return null;
  }
  return { day, month };
}

/**
 * `27/dic` plus today's Argentina date -> ISO `yyyy-mm-dd`. The home omits the year, so it is the
 * current one; a date more than 60 days in the past belongs to the next cycle and rolls over.
 * An impossible day (`31/feb`) is not a date and yields `null`.
 */
function resolveClosingDate(day: number, month: number, today: Date): string | null {
  const year = today.getUTCFullYear();
  let candidate = new Date(Date.UTC(year, month - 1, day));
  if (candidate.getUTCMonth() !== month - 1 || candidate.getUTCDate() !== day) {
    return null;
  }
  if (candidate.getTime() < today.getTime() - PAST_DAYS_LIMIT * DAY_MS) {
    candidate = new Date(Date.UTC(year + 1, month - 1, day));
  }
  const yyyy = String(candidate.getUTCFullYear()).padStart(4, "0");
  const mm = String(candidate.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(candidate.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * `Total hasta hoy $ 123.456 , 78` -> `123456.78`. The anchor is the label, so the adjacent
 * `Límite disponible $ 1.234.567 , 89` can never be mistaken for the balance.
 */
function balanceMatch(value: string): number | null {
  const match = /Total hasta hoy\s*\$?\s*([0-9]{1,3}(?:\.[0-9]{3})*|[0-9]+)(?:\s*,\s*([0-9]{1,2}))?/.exec(
    normalize(value)
  );
  if (match === null) {
    return null;
  }
  const integerPart = (match[1] ?? "").replace(/\./g, "");
  const decimals = match[2] ?? "";
  const amount = Number.parseFloat(decimals.length > 0 ? `${integerPart}.${decimals}` : integerPart);
  return Number.isFinite(amount) ? amount : null;
}

/** The visible text plus the preloaded payload, read in one go from inside the page. */
async function readHome(page: ProviderPage): Promise<HomeSnapshot> {
  return page.evaluate(() => {
    const text =
      typeof document.body?.innerText === "string" ? document.body.innerText : "";
    let html = "";
    const scripts = document.querySelectorAll("script");
    for (const script of Array.from(scripts)) {
      const content = script.textContent ?? "";
      if (content.includes("Cierra el") || content.includes("Total hasta hoy")) {
        html = content;
        break;
      }
    }
    if (html.length === 0 && document.documentElement !== null) {
      html = document.documentElement.outerHTML;
    }
    return { text, html };
  });
}

/** The home is logged in when it publishes the card, and logged out otherwise. */
function isLoggedIn(text: string): boolean {
  return text.includes("Total hasta hoy") || /Tarjeta de cr[eé]dito/i.test(text);
}

/**
 * The provider's read as typed code: no network, no token, no login. It parses the closing date
 * from the visible text (falling back to the preloaded payload) and the balance in es-AR format.
 * `now` is a test seam for the Argentina year rule; the injected script takes the same value.
 */
export async function readInPage(page: ProviderPage, now: Date = new Date()): Promise<ReadResult> {
  const snapshot = await readHome(page);
  const text = normalize(typeof snapshot.text === "string" ? snapshot.text : "");
  const html = normalize(typeof snapshot.html === "string" ? snapshot.html : "");

  if (!isLoggedIn(text)) {
    return { reason: "no-session", cards: [], counts: emptyCounts(), error: null };
  }

  const closing = closingMatch(text) ?? closingMatch(html);
  const closingDate = closing === null ? null : resolveClosingDate(closing.day, closing.month, argentinaToday(now));
  // Fail closed: a card without a closing date would show a blank C, which is worse than an error.
  if (closingDate === null) {
    return { reason: "api-error", cards: [], counts: emptyCounts(), error: CLOSING_UNREADABLE };
  }

  return {
    reason: "ok",
    counts: { credit: 1, fetched: 1 },
    error: null,
    cards: [
      {
        cardId: MERCADOPAGO_CARD_ID,
        idHash: "",
        label: MERCADOPAGO_LABEL,
        lastFour: "",
        brand: MERCADOPAGO_BRAND,
        closingDate,
        // MercadoPago does not publish a due date on the web ("vencim*"/"due_date" never appear),
        // so V is left empty and the key renders it as a dash.
        dueDate: "",
        balanceArs: balanceMatch(text) ?? balanceMatch(html),
      },
    ],
  };
}

/**
 * The read as ego-browser script source. It takes the same optional `nowMs` as the typed read so
 * the checks can pin the year rule; the real round passes no clock and uses the current time.
 */
function pageReadsSource(): string {
  return `// MercadoPago: the card sits in the HTML of the home page, not behind an XHR.
const MP_MONTHS = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, oct: 10, nov: 11, dic: 12 };
const MP_PAST_DAYS = 60;
const MP_DAY_MS = 86400000;
const MP_CLOSING_DETAIL = "${CLOSING_UNREADABLE}";

// The payload escapes the slash of "27\\/dic"; the visible text does not.
function mpNormalize(value) {
  return String(value || "").replace(/\\\\/g, "").replace(/\\s+/g, " ").trim();
}

function mpClosing(value) {
  var match = /Cierra el (\\d{1,2})\\s*[/]\\s*([a-zA-Z]{3})/.exec(mpNormalize(value));
  if (!match) return null;
  var month = MP_MONTHS[match[2].toLowerCase()];
  var day = parseInt(match[1], 10);
  if (!month || !day) return null;
  return { day: day, month: month };
}

// Argentina is UTC-3 all year, so a fixed zone conversion is enough to know "today" there.
function mpArgentinaToday(nowMs) {
  var moment = nowMs === undefined ? new Date() : new Date(nowMs);
  var year = moment.getUTCFullYear();
  var month = moment.getUTCMonth() + 1;
  var day = moment.getUTCDate();
  try {
    var parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Argentina/Buenos_Aires",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(moment);
    for (var index = 0; index < parts.length; index += 1) {
      if (parts[index].type === "year") year = parseInt(parts[index].value, 10);
      if (parts[index].type === "month") month = parseInt(parts[index].value, 10);
      if (parts[index].type === "day") day = parseInt(parts[index].value, 10);
    }
  } catch (error) {
    // Fallback only: the UTC date is at most one day ahead of Argentina.
  }
  return new Date(Date.UTC(year, month - 1, day));
}

function mpResolveClosing(day, month, today) {
  var year = today.getUTCFullYear();
  var candidate = new Date(Date.UTC(year, month - 1, day));
  if (candidate.getUTCMonth() !== month - 1 || candidate.getUTCDate() !== day) return null;
  if (candidate.getTime() < today.getTime() - MP_PAST_DAYS * MP_DAY_MS) {
    candidate = new Date(Date.UTC(year + 1, month - 1, day));
  }
  var pad = function (value) { return value < 10 ? "0" + value : String(value); };
  return String(candidate.getUTCFullYear()) + "-" + pad(candidate.getUTCMonth() + 1) + "-" + pad(candidate.getUTCDate());
}

function mpBalance(value) {
  var match = /Total hasta hoy\\s*\\$?\\s*([0-9]{1,3}(?:\\.[0-9]{3})*|[0-9]+)(?:\\s*,\\s*([0-9]{1,2}))?/.exec(mpNormalize(value));
  if (!match) return null;
  var integerPart = match[1].replace(/\\./g, "");
  var decimals = match[2] || "";
  var amount = parseFloat(decimals ? integerPart + "." + decimals : integerPart);
  return isFinite(amount) ? amount : null;
}

async function readInPage(page, token, nowMs) {
  var snapshot = await page.evaluate(function () {
    var visible = document.body && typeof document.body.innerText === "string" ? document.body.innerText : "";
    var payload = "";
    var scripts = document.querySelectorAll("script");
    for (var index = 0; index < scripts.length; index += 1) {
      var content = scripts[index].textContent || "";
      if (content.indexOf("Cierra el") >= 0 || content.indexOf("Total hasta hoy") >= 0) {
        payload = content;
        break;
      }
    }
    if (!payload && document.documentElement) payload = document.documentElement.outerHTML;
    return { text: visible, html: payload };
  });

  var text = mpNormalize(snapshot && snapshot.text ? snapshot.text : "");
  var html = mpNormalize(snapshot && snapshot.html ? snapshot.html : "");
  var loggedIn = text.indexOf("Total hasta hoy") >= 0 || /Tarjeta de cr[eé]dito/i.test(text);
  if (!loggedIn) return { reason: "no-session", cards: [], counts: { credit: 0, fetched: 0 }, error: null };

  var closing = mpClosing(text) || mpClosing(html);
  var closingDate = closing === null ? null : mpResolveClosing(closing.day, closing.month, mpArgentinaToday(nowMs));
  if (!closingDate) {
    return { reason: "api-error", cards: [], counts: { credit: 0, fetched: 0 }, error: MP_CLOSING_DETAIL };
  }

  return {
    reason: "ok",
    cards: [{
      cardId: "${MERCADOPAGO_CARD_ID}",
      idHash: "",
      label: "${MERCADOPAGO_LABEL}",
      lastFour: "",
      brand: "${MERCADOPAGO_BRAND}",
      closingDate: closingDate,
      // No due date on the website: the key shows a dash for V.
      dueDate: "",
      balanceArs: mpBalance(text) !== null ? mpBalance(text) : mpBalance(html)
    }],
    counts: { credit: 1, fetched: 1 },
    error: null
  };
}
`;
}

/**
 * The provider's bootstrap source. This bank has no login form the plugin may use: the session is
 * already in the browser's cookies, so the only preparation is waiting for the home to render
 * before reading it. No credential is filled, submitted or embedded.
 */
function loginSource(): string {
  return `const LOGIN_URL = "${MERCADOPAGO_LOGIN_URL}";
const HOME_ATTEMPTS = 30;
const HOME_POLL_MS = 500;

// The home renders on the client: wait for the first visible text instead of a fixed delay, so a
// slow load is not read as "logged out". A blank page still ends in the read's own no-session.
async function waitForHome(page) {
  for (let attempt = 0; attempt < HOME_ATTEMPTS; attempt += 1) {
    const text = await page.evaluate(function () {
      return document.body ? (document.body.innerText || "") : "";
    });
    if (typeof text === "string" && text.trim().length > 0) return true;
    if (attempt + 1 < HOME_ATTEMPTS) await page.waitForTimeout(HOME_POLL_MS);
  }
  return false;
}
`;
}

/** The collector's step: open the home, let it settle and read it. Never fills anything. */
function collectorBodySource(): string {
  return `  await page.goto(LOGIN_URL);
  await waitForHome(page);
  const read = await readInPage(page, null);
  reason = read.reason;
  cards = read.cards;
  counts = read.counts;
  error = read.error;`;
}

export const mercadopago: ProviderDefinition = {
  id: MERCADOPAGO_ID,
  name: MERCADOPAGO_NAME,
  loginUrl: MERCADOPAGO_LOGIN_URL,
  requiresCredentials: false,
  readInPage,
  pageReadsSource,
  loginSource,
  collectorBodySource,
};
