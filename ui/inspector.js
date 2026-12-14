/*
 * Property inspector.
 *
 * No CDN, no external network: the raw `connectElgatoStreamDeckSocket` global plus a small
 * WebSocket client (`setSettings`, `getSettings`, `sendToPlugin`, `sendToPropertyInspector`).
 *
 * One action, one button: "Actualizar". The plugin never logs in; it runs the startup collector,
 * which is the only thing that talks to the bank. This panel only has to say which bank and which
 * card the key shows, how old the cached dates are, and what failed last time.
 *
 * "Banco" picks the provider. Its card list comes from that provider's own cache, and every
 * settings write persists `{ provider, cardId, accent }` together because `setSettings` replaces
 * the whole payload.
 *
 * The credentials block is per bank too: "Credenciales de" lists the banks that need a credential
 * with their own saved state, and Guardar / Borrar act only on the selected one. A bank that keeps
 * its session in cookies shows "No requiere credenciales" instead of the form.
 */
(() => {
  "use strict";

  /** @type {WebSocket | null} */
  let socket = null;
  /** @type {string | null} */
  let contextId = null;
  /** @type {string | null} */
  let actionUuid = null;
  let refreshTimer = 0;
  /** Last `cardId` received from the action settings; survives a repopulated dropdown. */
  let settingsCardId = "";
  /** Selected bank; empty until the settings or the plugin's provider list arrive. */
  let settingsProvider = "";
  /** Accent colour of this instance (#rrggbb); the key uses it for the top border. */
  const DEFAULT_ACCENT = "#ec0000";
  let settingsAccent = DEFAULT_ACCENT;
  /** Last `cards` payload, so a credential reply can redraw the status block. */
  let lastCardsPayload = null;
  /** Bank whose credential the form edits; follows "Banco" when that bank needs one. */
  let credentialsProvider = "";
  const NO_CREDENTIALS_TEXT = "No requiere credenciales";

  const byId = (id) => document.getElementById(id);
  const providerSelect = byId("provider");
  const cardSelect = byId("card");
  const refreshButton = byId("refresh");
  const statusLine = byId("status");
  const credsLine = byId("creds");
  const dniInput = byId("dni");
  const usuarioInput = byId("usuario");
  const claveInput = byId("clave");
  const saveButton = byId("save");
  const clearButton = byId("clear");
  const credentialsSelect = byId("cred-provider");
  const credentialsForm = byId("credentials-form");
  const credentialsNone = byId("credentials-none");
  const credentialsState = byId("creds-state");
  const credentialsPath = byId("creds-path");
  /** Every control the credential form owns; a bank without credentials disables all of them. */
  const credentialsFields = [dniInput, usuarioInput, claveInput, saveButton, clearButton];

  function send(message) {
    if (socket !== null && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  function setSettings(settings) {
    send({ event: "setSettings", context: contextId, payload: settings });
  }

  function sendToPlugin(payload) {
    send({ event: "sendToPlugin", action: actionUuid, context: contextId, payload: payload });
  }

  function shortDate(iso) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
    return match === null ? "—" : match[3] + "/" + match[2];
  }

  /** ISO timestamp -> dd/mm/aaaa; null when it cannot be read. */
  function fullDate(iso) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
    return match === null ? null : match[3] + "/" + match[2] + "/" + match[1];
  }

  /** Whole days as the plugin counted them, never negative and never NaN. */
  function daysValue(days) {
    return typeof days === "number" && Number.isFinite(days) ? Math.max(0, days) : 0;
  }

  const REFRESH_LABEL = "Actualizar";

  function setBusy(busy) {
    refreshButton.disabled = busy;
    refreshButton.textContent = busy ? "Actualizando…" : REFRESH_LABEL;
  }

  /** Display name of the payload's bank, looked up in the list the plugin sent. */
  function providerName(payload) {
    const list = Array.isArray(payload.providers) ? payload.providers : [];
    const entry = list.find((item) => item && item.id === payload.provider);
    if (entry && typeof entry.name === "string" && entry.name.length > 0) {
      return entry.name;
    }
    return typeof payload.provider === "string" ? payload.provider : "";
  }

  function withBank(bank, text) {
    return bank.length > 0 ? bank + " · " + text : text;
  }

  /**
   * The banks that need a credential, as the plugin listed them. An older payload without the list
   * still says whether the selected bank has a credential saved, so that is folded in rather than
   * claiming the bank needs none.
   */
  function credentialEntries(payload) {
    const list = Array.isArray(payload.credentialsProviders) ? payload.credentialsProviders : [];
    const entries = list
      .filter((entry) => entry && typeof entry.id === "string" && typeof entry.name === "string")
      .map((entry) => ({ id: entry.id, name: entry.name, has: entry.has === true }));
    if (
      entries.length === 0 &&
      typeof payload.provider === "string" &&
      payload.provider.length > 0 &&
      payload.provider === settingsProvider &&
      typeof payload.hasCredentials === "boolean"
    ) {
      entries.push({ id: payload.provider, name: providerName(payload) || payload.provider, has: payload.hasCredentials });
    }
    return entries;
  }

  function credentialEntryFor(payload, id) {
    return credentialEntries(payload).find((entry) => entry.id === id) || null;
  }

  function credentialLabel(entry) {
    return entry.name + " · " + (entry.has ? "Guardadas ✓" : "Sin credenciales");
  }

  /**
   * The credentials block: one blob per bank, so this selector lists the banks that need a
   * credential and each one's saved state. It follows "Banco" when that bank needs a credential,
   * but another bank's credential can still be managed here without changing the key.
   */
  function renderCredentialsBlock(payload) {
    const entries = credentialEntries(payload);
    if (!entries.some((entry) => entry.id === credentialsProvider)) {
      const preferred = entries.find((entry) => entry.id === settingsProvider);
      credentialsProvider = preferred ? preferred.id : entries.length > 0 ? entries[0].id : "";
    }

    const requires = entries.some((entry) => entry.id === settingsProvider);

    credentialsSelect.innerHTML = "";
    for (const entry of entries) {
      const option = document.createElement("option");
      option.value = entry.id;
      option.textContent = credentialLabel(entry);
      credentialsSelect.appendChild(option);
    }
    credentialsSelect.value = entries.some((entry) => entry.id === credentialsProvider) ? credentialsProvider : "";
    credentialsSelect.disabled = entries.length === 0 || !requires;

    // A bank that needs no credential hides the whole form instead of leaving dead fields behind.
    for (const field of credentialsFields) {
      field.disabled = !requires;
    }
    credentialsForm.hidden = !requires;
    credentialsNone.hidden = requires;
    credentialsNone.textContent = NO_CREDENTIALS_TEXT;

    const active = entries.find((entry) => entry.id === credentialsProvider) || null;
    credentialsState.textContent = active === null ? "" : active.has ? "Guardadas ✓" : "Sin credenciales";
    credentialsPath.textContent =
      "%LOCALAPPDATA%\\santander-cards-sd\\credentials-" +
      (requires && active !== null ? active.id : "<banco>") +
      ".bin";
  }

  /**
   * The status block, one fact per line so nothing has to be parsed out of a sentence.
   *
   * `hasLiveSession === null` means the plugin did not look (a refresh answered from a fresh cache),
   * so the session line is left out instead of claiming the session is closed.
   */
  function renderStatus(payload) {
    const lines = [];
    const bank = providerName(payload);
    const credentialBank =
      typeof payload.provider === "string" && payload.provider.length > 0 ? payload.provider : settingsProvider;
    const credential = credentialEntryFor(payload, credentialBank);

    // Only a bank that needs a credential reports one: MercadoPago is not missing a secret.
    if (credential !== null) {
      lines.push(withBank(bank, credential.has ? "Credenciales guardadas ✓" : "Sin credenciales cargadas"));
    }

    if (payload.hasLiveSession === true) {
      lines.push("Sesión de Santander detectada");
    } else if (payload.hasLiveSession === false) {
      lines.push("Sin sesión abierta en ego lite");
    }

    const date = fullDate(payload.refreshedAt);
    if (date === null) {
      lines.push(withBank(bank, "Sin datos todavía"));
    } else {
      const days = daysValue(payload.ageDays);
      lines.push(withBank(bank, "Datos del " + date + " (" + days + (days === 1 ? " día)" : " días)")));
    }

    if (payload.stale) {
      lines.push("⚠ Desactualizados: abrí Santander en ego lite y tocá Actualizar.");
    }
    if (payload.lastError) {
      lines.push("Último error: " + payload.lastError);
    }
    if (payload.message) {
      lines.push(payload.message);
    }

    statusLine.textContent = lines.join("\n");
    statusLine.className = payload.lastError ? "status error" : "status";
  }

  /**
   * The "Banco" dropdown: every registered provider, keeping the current choice when it is still
   * there. The first entry is the plugin's default, so an instance saved without a provider lands on
   * Santander without writing anything.
   */
  function renderProviders(payload) {
    const list = (Array.isArray(payload.providers) ? payload.providers : []).filter(
      (entry) => entry && typeof entry.id === "string" && typeof entry.name === "string"
    );
    const wanted = settingsProvider || providerSelect.value || (typeof payload.provider === "string" ? payload.provider : "");

    providerSelect.innerHTML = "";
    for (const entry of list) {
      const option = document.createElement("option");
      option.value = entry.id;
      option.textContent = entry.name;
      if (entry.available === false) {
        option.disabled = true;
        option.textContent = entry.name + " (próximamente)";
      }
      providerSelect.appendChild(option);
    }

    // Enabled as soon as one bank can be chosen; pending entries stay visible but not selectable.
    providerSelect.disabled = list.filter((item) => item.available !== false).length === 0;
    const keep = list.some((entry) => entry.id === wanted) ? wanted : list.length > 0 ? list[0].id : "";
    providerSelect.value = keep;
    settingsProvider = keep;
  }

  function renderCards(payload) {
    const cards = Array.isArray(payload.cards) ? payload.cards : [];
    const previous = cardSelect.value || settingsCardId;

    lastCardsPayload = payload;
    renderProviders(payload);

    cardSelect.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = cards.length === 0 ? "Sin tarjetas en caché" : "Elegí una tarjeta…";
    cardSelect.appendChild(placeholder);

    for (const card of cards) {
      const option = document.createElement("option");
      option.value = card.cardId;
      option.textContent = card.label + " · cierre " + shortDate(card.closingDate);
      cardSelect.appendChild(option);
    }

    cardSelect.disabled = cards.length === 0;
    // Keep whatever was selected if it still exists.
    const keep = cards.some((card) => card.cardId === previous) ? previous : "";
    cardSelect.value = keep;

    renderCredentialsBlock(payload);
    renderStatus(payload);
    setBusy(false);
  }

  /**
   * A save/clear reply carries the new state of one bank: fold it into the last cards payload,
   * redraw the credentials block and status, so neither ever contradicts the form.
   */
  function renderCredentials(payload) {
    const repliedProvider =
      typeof payload.provider === "string" && payload.provider.length > 0 ? payload.provider : credentialsProvider;

    if (lastCardsPayload !== null) {
      const listed = Array.isArray(payload.credentialsProviders)
        ? payload.credentialsProviders.map((entry) =>
            entry && entry.id === repliedProvider && typeof payload.hasCredentials === "boolean"
              ? { ...entry, has: payload.hasCredentials }
              : entry
          )
        : lastCardsPayload.credentialsProviders;
      lastCardsPayload = { ...lastCardsPayload, credentialsProviders: listed };
      if (typeof payload.hasCredentials === "boolean" && lastCardsPayload.provider === repliedProvider) {
        lastCardsPayload.hasCredentials = payload.hasCredentials;
      }
      renderCredentialsBlock(lastCardsPayload);
      renderStatus(lastCardsPayload);
    } else if (Array.isArray(payload.credentialsProviders)) {
      renderCredentialsBlock(payload);
    }

    credsLine.textContent = payload.message ?? "";
    credsLine.className = payload.ok === false ? "status error" : "status";
    if (payload.hasCredentials === true) {
      claveInput.value = "";
    }
  }

  function handleMessage(message) {
    switch (message.event) {
      case "didReceiveSettings": {
        const settings = message.payload?.settings ?? {};
        settingsCardId = typeof settings.cardId === "string" ? settings.cardId : "";
        if (settingsCardId.length > 0) {
          cardSelect.value = settingsCardId;
        }
        // An instance saved without a provider has none here: it stays empty and the plugin's own
        // default (the first entry of its list) fills it in, so nothing is rewritten behind the user's
        // back.
        if (typeof settings.provider === "string" && settings.provider.length > 0) {
          settingsProvider = settings.provider;
          providerSelect.value = settingsProvider;
        }
        settingsAccent = typeof settings.accent === "string" && /^#[0-9a-fA-F]{6}$/.test(settings.accent)
          ? settings.accent
          : DEFAULT_ACCENT;
        renderAccent();
        if (lastCardsPayload !== null) {
          renderCredentialsBlock(lastCardsPayload);
        }
        return;
      }
      case "sendToPropertyInspector": {
        const payload = message.payload ?? {};
        if (payload.type === "cards") {
          renderCards(payload);
        } else if (payload.type === "credentials") {
          renderCredentials(payload);
        }
        return;
      }
      default:
        return;
    }
  }

  /** Every settings write carries all three fields: setSettings replaces the whole payload. */
  function currentSettings() {
    return { provider: settingsProvider, cardId: cardSelect.value, accent: settingsAccent };
  }

  function renderAccent() {
    for (const swatch of document.querySelectorAll(".swatch")) {
      swatch.classList.toggle("selected", swatch.dataset.color === settingsAccent);
      swatch.style.background = swatch.dataset.color;
    }
  }

  for (const swatch of document.querySelectorAll(".swatch")) {
    swatch.addEventListener("click", () => {
      settingsAccent = swatch.dataset.color || DEFAULT_ACCENT;
      renderAccent();
      setSettings(currentSettings());
    });
  }

  providerSelect.addEventListener("change", () => {
    settingsProvider = providerSelect.value;
    // The card belongs to the bank that was selected before: dropping it keeps the key honest
    // instead of showing a card id from another bank's cache.
    settingsCardId = "";
    cardSelect.value = "";
    setSettings(currentSettings());
    // The credentials block defaults to the bank the key now shows, when that bank needs one.
    const entries = lastCardsPayload === null ? [] : credentialEntries(lastCardsPayload);
    if (entries.some((entry) => entry.id === settingsProvider)) {
      credentialsProvider = settingsProvider;
      dniInput.value = "";
      usuarioInput.value = "";
      claveInput.value = "";
    }
    // Repopulate "Tarjeta" from that bank's own cache. Cache only: no collector, no bank call.
    sendToPlugin({ type: "get-cards", provider: settingsProvider });
  });

  credentialsSelect.addEventListener("change", () => {
    credentialsProvider = credentialsSelect.value;
    // The typed values belong to the bank that was selected before.
    dniInput.value = "";
    usuarioInput.value = "";
    claveInput.value = "";
    credsLine.textContent = "";
    if (lastCardsPayload !== null) {
      renderCredentialsBlock(lastCardsPayload);
    }
  });

  cardSelect.addEventListener("change", () => {
    settingsCardId = cardSelect.value;
    setSettings(currentSettings());
  });

  refreshButton.addEventListener("click", () => {
    // The plugin spawns the collector for this bank; it never logs in by itself.
    setBusy(true);
    statusLine.textContent = "Actualizando con el recolector…";
    statusLine.className = "status";
    sendToPlugin({ type: "refresh", provider: settingsProvider });
    // Safety net: re-enable the button even if the plugin never answers.
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => setBusy(false), 180000);
  });

  saveButton.addEventListener("click", () => {
    const dni = dniInput.value.trim();
    const usuario = usuarioInput.value.trim();
    const clave = claveInput.value;

    if (dni.length === 0 || usuario.length === 0 || clave.length === 0) {
      credsLine.textContent = "Completá DNI, usuario y clave.";
      credsLine.className = "status error";
      return;
    }

    sendToPlugin({ type: "save-credentials", provider: credentialsProvider, dni: dni, usuario: usuario, clave: clave });
    // The password is never echoed back and never stored in the DOM longer than needed.
    claveInput.value = "";
    credsLine.textContent = "Guardando…";
    credsLine.className = "status";
  });

  clearButton.addEventListener("click", () => {
    dniInput.value = "";
    usuarioInput.value = "";
    claveInput.value = "";
    sendToPlugin({ type: "clear-credentials", provider: credentialsProvider });
    credsLine.textContent = "Borrando…";
    credsLine.className = "status";
  });

  /**
   * Called by the Stream Deck application once the inspector is ready.
   * @param {number} port
   * @param {string} propertyInspectorUuid
   * @param {string} registerEvent
   * @param {string} info
   * @param {string} actionInfo
   */
  window.connectElgatoStreamDeckSocket = function (port, propertyInspectorUuid, registerEvent, info, actionInfo) {
    contextId = propertyInspectorUuid;

    let parsedAction = null;
    try {
      parsedAction = JSON.parse(actionInfo);
    } catch (error) {
      parsedAction = null;
    }
    actionUuid = parsedAction !== null && typeof parsedAction.action === "string" ? parsedAction.action : null;

    socket = new WebSocket("ws://127.0.0.1:" + port);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ event: registerEvent, uuid: propertyInspectorUuid }));
      socket.send(JSON.stringify({ event: "getSettings", context: propertyInspectorUuid }));
      // Cache plus the provider list: never a bank call, never a login. The empty provider makes
      // the plugin answer for its default bank, whose id the panel then adopts.
      sendToPlugin({ type: "get-cards", provider: settingsProvider });
    });
    socket.addEventListener("message", (event) => {
      try {
        handleMessage(JSON.parse(event.data));
      } catch (error) {
        // Ignore malformed messages rather than blanking the inspector.
      }
    });
  };
})();
