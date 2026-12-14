/**
 * The provider registry.
 *
 * One list, one lookup. A new bank is a module that exports a `ProviderDefinition` plus one line
 * here. Nothing else in the plugin (cache, collector, key, inspector) changes, because all of them
 * speak `ProviderId` and ask this registry for the rest.
 *
 * Santander and MercadoPago are registered. A bank whose contract is not known yet can be listed as
 * pending, which the inspector shows disabled so the dropdown never pretends the choice exists.
 */

import type { ProviderDefinition, ProviderEntry, ProviderId } from "../core/types.js";
import { mercadopago } from "./mercadopago.js";
import { santander } from "./santander.js";

/** The provider the key, the inspector and the collector use when none is selected. */
export const DEFAULT_PROVIDER_ID: ProviderId = "santander";

const PROVIDERS: readonly ProviderDefinition[] = [santander, mercadopago];

/**
 * Banks that are named but have no definition yet. They are listed in the inspector as disabled so
 * the dropdown never pretends the choice exists. Every named bank is registered today, so the list
 * is empty; the mechanism stays for the next one.
 */
const PENDING: readonly ProviderEntry[] = [];

/** Every registered provider, in the order the inspector lists them. */
export function listProviders(): ProviderEntry[] {
  return [
    ...PROVIDERS.map((provider) => ({ id: provider.id, name: provider.name, available: true })),
    ...PENDING,
  ];
}

/** Only the providers that can actually be used. */
export function listAvailableProviders(): ProviderEntry[] {
  return PROVIDERS.map((provider) => ({ id: provider.id, name: provider.name, available: true }));
}

/**
 * The providers whose collector needs a stored credential. A bank that keeps its session in cookies
 * (`requiresCredentials: false`) is left out, so the inspector never asks for a secret it would not
 * use.
 */
export function listCredentialProviders(): ProviderDefinition[] {
  return PROVIDERS.filter((provider) => provider.requiresCredentials !== false);
}

/** The definition of `id`, or `undefined` when that bank is not registered. */
export function getProvider(id: string | undefined): ProviderDefinition | undefined {
  if (typeof id !== "string" || id.length === 0) {
    return undefined;
  }
  return PROVIDERS.find((provider) => provider.id === id);
}

/** Whether a value coming from settings or a message is a registered provider id. */
export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && getProvider(value) !== undefined;
}

/**
 * The definition of `id`, falling back to the default one when the value is missing. An unknown
 * value throws instead of silently showing another bank's cards.
 */
export function resolveProvider(id: string | undefined): ProviderDefinition {
  if (id === undefined || id.length === 0) {
    return requireProvider(DEFAULT_PROVIDER_ID);
  }
  return requireProvider(id);
}

/** Like `getProvider`, but a bank that is not registered is a programming error, not a `null`. */
export function requireProvider(id: string): ProviderDefinition {
  const provider = getProvider(id);
  if (provider === undefined) {
    throw new Error(`No hay un proveedor registrado para "${id}".`);
  }
  return provider;
}
