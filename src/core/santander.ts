/**
 * The bank's own payload contract.
 *
 * Neither network nor token lives here. The reads run inside the page, because the bank answers 401
 * to the same token from Node and 200 from `page.fetch()` inside the tab, so what is left for this
 * module is turning the payload the page emitted into `CardDates`, and its error codes into the
 * detail the user reads. The round's own shapes live in `types.ts`, because the provider boundary
 * shares them with every bank.
 */

import type { CardDates, ReadCounts, ReadReason, ReadResult } from "./types.js";

const REASONS: readonly ReadReason[] = [
  "ok",
  "no-tab",
  "no-token",
  "no-session",
  "stale",
  "ego-error",
  "api-unauthorized",
  "api-error",
];

/**
 * Machine codes the page script reports. They travel as codes so the injected script stays
 * accent-free and the wording lives in one place.
 */
const ERROR_DETAILS: Record<string, string> = {
  "no-credit-cards": "la respuesta no trajo tarjetas de crédito habilitadas",
  "cards-unreadable": "la respuesta del listado no se pudo leer",
  "limits-unreadable": "la respuesta de los límites no se pudo leer",
  "read-failed": "la lectura dentro de la página falló",
};

/** `null` stays `null`; `http-500` becomes the sentence a user can act on. */
export function errorDetail(code: string | null): string | null {
  if (code === null) {
    return null;
  }
  if (code.startsWith("http-")) {
    return `Santander respondió HTTP ${code.slice("http-".length)}`;
  }
  return ERROR_DETAILS[code] ?? code;
}

export function emptyCounts(): ReadCounts {
  return { credit: 0, fetched: 0 };
}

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

/**
 * A card needs an id: the key picks a card by `cardId`. `idHash` is optional because a provider that
 * reads the card out of a page (MercadoPago) has no such value, and Santander always supplies one.
 */
function parseCards(value: unknown): CardDates[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const cards: CardDates[] = [];
  for (const entry of value) {
    const card = asRecord(entry);
    if (card === null) {
      continue;
    }
    const cardId = asString(card.cardId);
    if (cardId.length === 0) {
      continue;
    }
    cards.push({
      cardId,
      idHash: asString(card.idHash),
      label: asString(card.label),
      lastFour: asString(card.lastFour),
      brand: asString(card.brand),
      closingDate: asString(card.closingDate),
      dueDate: asString(card.dueDate),
      balanceArs: asNumber(card.balanceArs),
    });
  }
  return cards;
}

/** `fetched` is counted from the cards that survived parsing, not from what the page claimed. */
function parseCounts(value: unknown, fetched: number): ReadCounts {
  const counts = asRecord(value);
  const credit = asNumber(counts?.credit);
  return {
    credit: credit !== null && credit >= 0 ? Math.trunc(credit) : fetched,
    fetched,
  };
}

/**
 * Turns one payload line from the page round into the typed result. The token has no field here on
 * purpose: it never leaves the page, so no caller can read, log or cache it.
 */
export function parseReadPayload(payload: Record<string, unknown>): ReadResult {
  const reported = asString(payload.reason);
  const reason: ReadReason = REASONS.includes(reported as ReadReason)
    ? (reported as ReadReason)
    : "ego-error";

  const cards = parseCards(payload.cards);
  const code = asString(payload.error);
  return {
    reason,
    cards,
    counts: parseCounts(payload.counts, cards.length),
    error: errorDetail(code.length > 0 ? code : null),
  };
}
