/**
 * The key face: a 144x144 SVG data URI rendered with `setImage`, no titles, no PNGs.
 *
 * Each instance reads its own settings, so two keys can show two different cards, and two cards of
 * two different banks: `settings.provider` picks which provider's cache this key reads. `cardId` is
 * unique per provider only, so the same id on two banks is two different cards. Appearing on the
 * deck only reads the cache: no network, no browser, no login.
 */

import streamDeck, {
  action,
  SingletonAction,
  type DidReceiveSettingsEvent,
  type KeyAction,
  type KeyDownEvent,
  type WillAppearEvent,
} from "@elgato/streamdeck";

import { isStale, readCache } from "../core/cache.js";
import { runCollectorProcess } from "../core/collector-process.js";
import type { CacheFile, CardDates, ProviderId } from "../core/types.js";
import { DEFAULT_PROVIDER_ID, isProviderId } from "../providers/registry.js";

export type CardSettings = {
  /** Which bank this key shows; the default is Santander until settings say otherwise. */
  provider?: ProviderId;
  cardId?: string;
  /** Top border colour of this instance, as #rrggbb. */
  accent?: string;
};

const FONT = "Segoe UI, Helvetica, Arial, sans-serif";
const INK = "#f5f5f7";
const MUTED = "#9aa0a6";
const DIM = "#6b6f76";
const SURFACE = "#15151a";
const DEFAULT_ACCENT = "#ec0000";
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const WARNING = "#f2a900";

type Face =
  | { kind: "card"; card: CardDates; stale: boolean }
  | { kind: "empty"; hint: string }
  | { kind: "updating" };

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** ISO yyyy-mm-dd -> dd/MM; anything else is shown as a dash. */
function shortDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return match === null ? "—" : `${match[3]}/${match[2]}`;
}

/** Per-instance accent, restricted to #rrggbb so a stray setting cannot inject into the SVG. */
function accentColor(settings: CardSettings): string {
  return typeof settings.accent === "string" && HEX_COLOR.test(settings.accent) ? settings.accent : DEFAULT_ACCENT;
}

/**
 * The provider this instance shows. A missing setting is Santander, like the build that had only one
 * bank; an unknown value falls back to it too, so an old or hand-edited setting never leaves a key
 * blank.
 */
export function providerOf(settings: CardSettings): ProviderId {
  return isProviderId(settings.provider) ? settings.provider : DEFAULT_PROVIDER_ID;
}

/** 222485 -> "222 k", 5020 -> "5 k"; below a thousand the exact amount says more than "0 k". */
export function formatThousands(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }
  const thousands = Math.round(value / 1000);
  if (thousands === 0) {
    return value === 0 ? "0 k" : "<1 k";
  }
  return `${thousands} k`;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function cardFace(card: CardDates, stale: boolean): string {
  const label = escapeXml(truncate(card.label, 14));
  const warning = stale
    ? `<circle cx="126" cy="30" r="12" fill="${WARNING}"/>` +
      `<text x="126" y="35" text-anchor="middle" font-family="${FONT}" font-size="15" font-weight="700" fill="${SURFACE}">!</text>`
    : "";

  return `<g opacity="${stale ? "0.45" : "1"}">
    <text x="68" y="32" text-anchor="middle" font-family="${FONT}" font-size="16" font-weight="700" fill="${INK}">${label}</text>
    <text x="14" y="62" font-family="${FONT}" font-size="14" font-weight="700" fill="${MUTED}">C</text>
    <text x="130" y="64" text-anchor="end" font-family="${FONT}" font-size="23" font-weight="600" fill="${INK}">${shortDate(card.closingDate)}</text>
    <text x="14" y="92" font-family="${FONT}" font-size="14" font-weight="700" fill="${MUTED}">V</text>
    <text x="130" y="94" text-anchor="end" font-family="${FONT}" font-size="23" font-weight="600" fill="${INK}">${shortDate(card.dueDate)}</text>
    <text x="14" y="122" font-family="${FONT}" font-size="14" font-weight="700" fill="${MUTED}">M</text>
    <text x="130" y="124" text-anchor="end" font-family="${FONT}" font-size="23" font-weight="600" fill="${INK}">${formatThousands(card.balanceArs)}</text>
  </g>${warning}`;
}

function emptyFace(hint: string): string {
  return `<text x="72" y="64" text-anchor="middle" font-family="${FONT}" font-size="17" fill="${MUTED}">sin datos</text>
    <text x="72" y="88" text-anchor="middle" font-family="${FONT}" font-size="12" fill="${DIM}">${escapeXml(hint)}</text>`;
}

function updatingFace(): string {
  return `<text x="72" y="66" text-anchor="middle" font-family="${FONT}" font-size="16" fill="${INK}">actualizando</text>
    <text x="72" y="88" text-anchor="middle" font-family="${FONT}" font-size="12" fill="${DIM}">un momento</text>`;
}

function svgFor(face: Face, accent: string): string {
  let body: string;
  switch (face.kind) {
    case "card":
      body = cardFace(face.card, face.stale);
      break;
    case "updating":
      body = updatingFace();
      break;
    case "empty":
      body = emptyFace(face.hint);
      break;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect x="2" y="2" width="140" height="140" rx="18" fill="${SURFACE}"/>
  <rect x="2" y="2" width="140" height="7" rx="3.5" fill="${accent}"/>
  ${body}
</svg>`;
}

function dataUri(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

function selectedCard(cache: CacheFile | null, settings: CardSettings): CardDates | null {
  if (cache === null || settings.cardId === undefined || settings.cardId.length === 0) {
    return null;
  }
  return cache.cards.find((card) => card.cardId === settings.cardId) ?? null;
}

function faceFor(cache: CacheFile | null, settings: CardSettings): Face {
  const card = selectedCard(cache, settings);
  if (card !== null) {
    return { kind: "card", card, stale: isStale(cache) };
  }
  return {
    kind: "empty",
    hint: settings.cardId === undefined || settings.cardId.length === 0 ? "elegí la tarjeta" : "tocá para actualizar",
  };
}

async function paint(action: KeyAction<CardSettings>, face: Face, settings: CardSettings): Promise<void> {
  await action.setImage(dataUri(svgFor(face, accentColor(settings))));
}

async function renderCached(action: KeyAction<CardSettings>, settings: CardSettings): Promise<void> {
  // Only the selected provider's cache: one bank never shows another bank's dates.
  const cache = await readCache(providerOf(settings));
  await paint(action, faceFor(cache, settings), settings);
}

@action({ UUID: "com.ramiro.santandercards.key" })
export class CardKey extends SingletonAction<CardSettings> {
  /** One forced refresh per key at a time; two keys refresh independently. */
  private readonly refreshing = new Set<string>();

  override async onWillAppear(ev: WillAppearEvent<CardSettings>): Promise<void> {
    if (!ev.action.isKey()) {
      return;
    }
    // Draw the cached dates: offline and instant.
    await renderCached(ev.action, await ev.action.getSettings());
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<CardSettings>): Promise<void> {
    if (!ev.action.isKey()) {
      return;
    }
    await renderCached(ev.action, ev.payload.settings);
  }

  override async onKeyDown(ev: KeyDownEvent<CardSettings>): Promise<void> {
    if (!ev.action.isKey()) {
      return;
    }
    const key = ev.action;
    if (this.refreshing.has(key.id)) {
      return;
    }

    this.refreshing.add(key.id);
    try {
      const settings = await key.getSettings();
      const provider = providerOf(settings);
      await paint(key, { kind: "updating" }, settings);

      const result = await runCollectorProcess(provider);
      const cache = await readCache(provider);
      await paint(key, faceFor(cache, settings), settings);

      if (result.ok) {
        streamDeck.logger.info(
          `Recolector terminado (${provider}): ${cache?.cards.length ?? 0} tarjeta(s) en caché.`
        );
      } else {
        streamDeck.logger.warn(
          `El recolector (${provider}) no escribió la caché (código ${result.code ?? "desconocido"}${result.timedOut ? ", timeout" : ""}).`
        );
        await key.showAlert();
      }
    } catch (error) {
      streamDeck.logger.error(`Error inesperado al actualizar: ${error instanceof Error ? error.message : error}`);
      await key.showAlert();
    } finally {
      this.refreshing.delete(key.id);
    }
  }
}
