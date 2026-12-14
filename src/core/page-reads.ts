/**
 * The in-page read logic shared by the two ego lite rounds.
 *
 * The bank answers 401 to the very same JWT from Node and 200 from `page.fetch()` inside the tab, so
 * both callers (the borrowing round in `session.ts` and the startup collector) have to read the
 * cards from inside the page. This module holds that logic once, as ego-browser script source:
 * `sessionScript()` and `collectorScript()` interpolate it instead of keeping two copies that could
 * drift apart.
 *
 * The source is plain JavaScript evaluated by ego-browser, not by Node: it has to stay dependency
 * free, accent free (the wording lives in `santander.ts` as machine codes) and valid when embedded
 * in a template literal.
 */

export function pageReadsSource(): string {
  return `const CARDS_PATH = "/obp-servicios/bff/cards/cards";
const ACCEPT = "application/json, text/plain, */*";
const TIMEOUT_MS = 15000;
const MAX_CREDIT_CARDS = 6;

function asRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value;
}

function asString(value) {
  return typeof value === "string" ? value : "";
}

function asNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function arsBalance(value) {
  if (!Array.isArray(value)) return null;
  for (const entry of value) {
    const balance = asRecord(entry);
    if (balance === null) continue;
    if (balance.currency === "ARS") return asNumber(balance.value);
  }
  return null;
}

// The token travels raw in Authorization (no Bearer, no CSRF) but always from inside the page:
// same origin, page cookies and the headers the tab itself sends.
async function getJson(page, token, target) {
  const response = await page.fetch(target, {
    headers: { Accept: ACCEPT, Authorization: token },
    timeout: TIMEOUT_MS,
  });
  const status = response && typeof response.status === "number" ? response.status : 0;
  let body = null;
  try {
    if (response && typeof response.json === "function") {
      body = await response.json();
    } else if (response && typeof response.text === "function") {
      body = JSON.parse(await response.text());
    } else if (response && typeof response.body === "string" && response.body.length > 0) {
      // ego-browser's page.fetch() resolves to { ok, status, headers, body } with the payload
      // already decoded as text; it is not a fetch Response and has no json()/text().
      body = JSON.parse(response.body);
    }
  } catch (error) {
    body = null;
  }
  return { status: status, body: body };
}

async function readInPage(page, token) {
  const counts = { credit: 0, fetched: 0 };
  const list = await getJson(page, token, CARDS_PATH);
  if (list.status === 401) return { reason: "api-unauthorized", cards: [], counts: counts, error: null };
  if (list.status >= 400) return { reason: "api-error", cards: [], counts: counts, error: "http-" + list.status };
  const body = asRecord(list.body);
  if (body === null) return { reason: "api-error", cards: [], counts: counts, error: "cards-unreadable" };

  const raw = Array.isArray(body.cards) ? body.cards : [];
  const credit = [];
  for (const entry of raw) {
    const card = asRecord(entry);
    if (card === null) continue;
    if (card.isDebit === false && card.enabled === true) credit.push(card);
  }
  counts.credit = credit.length;

  const cards = [];
  let error = null;
  for (const card of credit.slice(0, MAX_CREDIT_CARDS)) {
    const id = asString(card.id);
    const idHash = asString(card.idHash);
    const limits = await getJson(
      page,
      token,
      CARDS_PATH + "/" + encodeURIComponent(id) + "/limits?idHash=" + encodeURIComponent(idHash)
    );
    // A dead token fails the whole round: asking for the next card would only repeat the 401.
    if (limits.status === 401) {
      counts.fetched = cards.length;
      return { reason: "api-unauthorized", cards: cards, counts: counts, error: null };
    }
    if (limits.status >= 400) {
      error = "http-" + limits.status;
      continue;
    }
    const limitsBody = asRecord(limits.body);
    if (limitsBody === null) {
      error = "limits-unreadable";
      continue;
    }
    const lastFour = asString(card.lastFourNumbers);
    const brand = asString(card.brand);
    cards.push({
      cardId: id,
      idHash: idHash,
      label: (brand + " " + lastFour).trim(),
      lastFour: lastFour,
      brand: brand,
      closingDate: asString(limitsBody.statementClosingDate),
      dueDate: asString(limitsBody.paymentDueDate),
      balanceArs: arsBalance(limitsBody.currentBalance),
    });
  }
  counts.fetched = cards.length;

  // An empty result would be written as an empty cache and hide a real answer: report it instead.
  if (cards.length === 0) {
    return { reason: "api-error", cards: [], counts: counts, error: error || "no-credit-cards" };
  }
  return { reason: "ok", cards: cards, counts: counts, error: error };
}
`;
}
