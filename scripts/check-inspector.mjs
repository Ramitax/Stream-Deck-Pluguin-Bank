/**
 * Property inspector checks.
 *
 * The inspector is plain DOM JavaScript with no build step, so it is driven directly: `node:vm`
 * runs `ui/inspector.js` against a tiny hand-rolled DOM plus a WebSocket stub, then the check feeds
 * it the same `sendToPropertyInspector` payloads the plugin sends. No dependency, no browser and
 * no bank call.
 *
 * The assertions are about what the panel shows after a realistic payload (one option per bank, the
 * cached cards, the credentials selector with each bank's saved state) and about the render path
 * finishing, which it proves by writing the status block for an empty or missing payload instead of
 * throwing.
 *
 * Run `npm run build` first only if you want the plugin copies refreshed; this check reads `ui/`.
 *
 *   node scripts/check-inspector.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const root = path.resolve(import.meta.dirname, "..");
const pageHtml = fs.readFileSync(path.join(root, "ui", "inspector.html"), "utf8");
const inspectorSource = fs.readFileSync(path.join(root, "ui", "inspector.js"), "utf8");

// --- a tiny DOM -------------------------------------------------------------------------------

/**
 * Just enough of an element for the inspector: text, value, options, listeners and the classes a
 * swatch uses. `innerHTML` only supports the clearing the inspector actually does.
 */
class StubElement {
  constructor(tag, id = "") {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this.children = [];
    this.listeners = new Map();
    this.dataset = {};
    this.style = {};
    this.classes = new Set();
    this.className = "";
    this.disabled = false;
    this.hidden = false;
    this.selected = false;
    this._text = "";
    this.classList = {
      add: (name) => this.classes.add(name),
      remove: (name) => this.classes.delete(name),
      contains: (name) => this.classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !this.classes.has(name) : Boolean(force);
        if (on) {
          this.classes.add(name);
        } else {
          this.classes.delete(name);
        }
        return on;
      },
    };
  }

  get options() {
    return this.children.filter((child) => child.tagName === "OPTION");
  }

  get textContent() {
    return this._text;
  }

  set textContent(value) {
    this._text = String(value);
  }

  get innerHTML() {
    return "";
  }

  set innerHTML(value) {
    if (String(value) !== "") {
      throw new Error(`stub: innerHTML con contenido no está soportado (${String(value)})`);
    }
    this.children = [];
  }

  appendChild(child) {
    this.children.push(child);
    // The browser auto-selects the first option of an empty select; later options do not steal it.
    if (child.tagName === "OPTION" && !this.options.some((option) => option.selected) && this.options.length === 1) {
      child.selected = true;
    }
    return child;
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ type, target: this });
    }
  }

  set value(next) {
    const target = String(next);
    // Only a select has option-selection semantics; an input or option keeps a plain string.
    if (this.tagName !== "SELECT") {
      this._value = target;
      return;
    }
    for (const option of this.options) {
      option.selected = option.value === target;
    }
  }

  get value() {
    if (this.tagName !== "SELECT") {
      return this._value ?? "";
    }
    const selected = this.options.find((option) => option.selected);
    return selected ? selected.value : "";
  }
}

/** Builds one element per `id` the real page declares, plus its swatches. */
function createDocument(html) {
  const elements = new Map();
  for (const match of html.matchAll(/<([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
    const tag = match[1];
    const attrs = match[2];
    const id = /\bid="([^"]+)"/.exec(attrs);
    if (id === null) {
      continue;
    }
    const element = new StubElement(tag, id[1]);
    const className = /\bclass="([^"]*)"/.exec(attrs);
    element.className = className === null ? "" : className[1];
    for (const name of element.className.split(/\s+/).filter(Boolean)) {
      element.classes.add(name);
    }
    const color = /\bdata-color="([^"]*)"/.exec(attrs);
    if (color !== null) {
      element.dataset.color = color[1];
    }
    element.hidden = /\bhidden\b/.test(attrs);
    elements.set(id[1], element);
  }

  const swatches = [];
  for (const match of html.matchAll(/<button\b([^>]*)>/g)) {
    const attrs = match[1];
    if (!/\bclass="swatch"/.test(attrs)) {
      continue;
    }
    const swatch = new StubElement("button");
    swatch.className = "swatch";
    const color = /\bdata-color="([^"]*)"/.exec(attrs);
    swatch.dataset.color = color === null ? "" : color[1];
    swatches.push(swatch);
  }

  return {
    elements,
    swatches,
    getElementById(id) {
      return elements.get(id) ?? null;
    },
    createElement(tag) {
      return new StubElement(tag);
    },
    querySelectorAll(selector) {
      if (selector === ".swatch") {
        return swatches;
      }
      throw new Error(`stub: selector no soportado: ${selector}`);
    },
  };
}

// --- a tiny WebSocket --------------------------------------------------------------------------

class WebSocketStub {
  static OPEN = 1;

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  send(data) {
    if (this.readyState !== WebSocketStub.OPEN) {
      throw new Error("stub: send con el socket todavía cerrado");
    }
    this.sent.push(JSON.parse(data));
  }

  emit(type, event) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }

  open() {
    this.readyState = WebSocketStub.OPEN;
    this.emit("open", {});
  }

  /** Feeds a `sendToPropertyInspector` message, with or without a payload. */
  receive(payload) {
    const message = { event: "sendToPropertyInspector" };
    if (payload !== undefined) {
      message.payload = payload;
    }
    this.emit("message", { data: JSON.stringify(message) });
  }

  receiveSettings(settings) {
    this.emit("message", { data: JSON.stringify({ event: "didReceiveSettings", payload: { settings } }) });
  }
}

// --- the harness --------------------------------------------------------------------------------

class Harness {
  constructor() {
    this.document = createDocument(pageHtml);
    this.window = {};
    this.sockets = [];

    const sockets = this.sockets;
    class WebSocket extends WebSocketStub {
      constructor(url) {
        super(url);
        sockets.push(this);
      }
    }

    const sandbox = {
      window: this.window,
      document: this.document,
      WebSocket,
      // The panel only schedules a safety net when Actualizar is pressed; nothing here clicks it.
      setTimeout: () => 0,
      clearTimeout: () => {},
      console: { log: () => {}, warn: () => {}, error: () => {} },
    };
    vm.createContext(sandbox);
    vm.runInContext(inspectorSource, sandbox, { filename: "ui/inspector.js" });

    this.window.connectElgatoStreamDeckSocket(
      4321,
      "pi-context",
      "registerPropertyInspector",
      JSON.stringify({ application: { language: "es" } }),
      JSON.stringify({ action: "com.ramiro.santandercards.card", context: "pi-context" })
    );
    this.socket = this.sockets[0];
    assert.notEqual(this.socket, undefined, "connectElgatoStreamDeckSocket no abrió un socket");
    this.socket.open();
  }

  el(id) {
    const element = this.document.getElementById(id);
    assert.notEqual(element, null, `falta #${id} en ui/inspector.html`);
    return element;
  }

  frames(event) {
    return this.socket.sent.filter((frame) => frame.event === event);
  }

  messages() {
    return this.frames("sendToPlugin").map((frame) => frame.payload);
  }

  settings() {
    return this.frames("setSettings").map((frame) => frame.payload);
  }

  receive(payload) {
    this.socket.receive(payload);
  }

  options(id) {
    return this.el(id).options.map((option) => ({
      value: option.value,
      text: option.textContent,
      selected: option.selected,
      disabled: option.disabled,
    }));
  }
}

/** A fresh panel with the same settings an installed key carries. */
function boot(settings = { provider: "santander", cardId: "", accent: "#ec0000" }) {
  const harness = new Harness();
  harness.socket.receiveSettings(settings);
  return harness;
}

// --- fixtures: what the plugin actually sends ---------------------------------------------------

const PROVIDERS = [
  { id: "santander", name: "Santander", available: true },
  { id: "mercadopago", name: "MercadoPago", available: true },
];

/** Only Santander needs a credential; MercadoPago keeps its session in cookies. */
const CREDENTIAL_PROVIDERS = [{ id: "santander", name: "Santander", has: true }];

const SANTANDER_CARDS = {
  type: "cards",
  provider: "santander",
  providers: PROVIDERS,
  credentialsProviders: CREDENTIAL_PROVIDERS,
  cards: [
    {
      provider: "santander",
      cardId: "card-visa",
      label: "VISA 4242",
      lastFour: "4242",
      brand: "VISA",
      closingDate: "2026-12-18",
      dueDate: "2027-01-07",
      balanceArs: 123456.78,
    },
    {
      provider: "santander",
      cardId: "card-amex",
      label: "AMEX 1234",
      lastFour: "1234",
      brand: "AMEX",
      closingDate: "2026-12-28",
      dueDate: "2027-01-15",
      balanceArs: null,
    },
  ],
  refreshedAt: "2026-12-13T12:00:00.000Z",
  ageDays: 0,
  stale: false,
  lastError: null,
  hasCredentials: true,
  collector: { at: "2026-12-13T12:00:00.000Z", result: "ok", message: "Datos actualizados." },
  message: "Datos actualizados.",
};

const MERCADOPAGO_CARDS = {
  type: "cards",
  provider: "mercadopago",
  providers: PROVIDERS,
  credentialsProviders: CREDENTIAL_PROVIDERS,
  cards: [],
  refreshedAt: null,
  ageDays: null,
  stale: false,
  lastError: null,
  hasCredentials: false,
  collector: { at: null, result: null, message: null },
  message: null,
};

let checks = 0;
let failures = 0;

function check(name, fn) {
  try {
    fn();
    checks += 1;
    console.log(`ok ${checks} - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL - ${name}\n  ${error instanceof Error ? error.message : String(error)}`);
  }
}

// --- the checks ---------------------------------------------------------------------------------

console.log("panel de propiedades");

check("se registra como inspector y pide la caché sin llamar al banco", () => {
  const harness = boot();
  assert.equal(harness.socket.url, "ws://127.0.0.1:4321");
  assert.deepEqual(
    harness.socket.sent.slice(0, 2).map((frame) => frame.event),
    ["registerPropertyInspector", "getSettings"]
  );
  // The empty provider asks the plugin for its default bank; no refresh is requested.
  assert.deepEqual(harness.messages(), [{ type: "get-cards", provider: "" }]);
  assert.deepEqual(
    harness.socket.sent.filter((frame) => frame.event === "sendToPlugin" && frame.payload.type === "refresh"),
    []
  );
});

check("Banco lista exactamente un banco por proveedor", () => {
  const harness = boot();
  harness.receive(SANTANDER_CARDS);

  assert.deepEqual(
    harness.options("provider").map((option) => [option.value, option.text]),
    [
      ["santander", "Santander"],
      ["mercadopago", "MercadoPago"],
    ]
  );
  assert.equal(harness.el("provider").disabled, false);
  assert.equal(harness.el("provider").value, "santander");
});

check("Tarjeta lista las tarjetas de la caché y conserva la elegida", () => {
  const harness = boot({ provider: "santander", cardId: "card-amex", accent: "#2ecc71" });
  harness.receive(SANTANDER_CARDS);

  const options = harness.options("card");
  assert.equal(options.length, 3);
  assert.deepEqual(
    options.map((option) => option.value),
    ["", "card-visa", "card-amex"]
  );
  assert.equal(options[0].text, "Elegí una tarjeta…");
  assert.equal(options[1].text, "VISA 4242 · cierre 18/12");
  assert.equal(options[2].text, "AMEX 1234 · cierre 28/12");
  assert.equal(harness.el("card").value, "card-amex");
  assert.equal(harness.el("card").disabled, false);
});

check("Credenciales de lista los bancos que piden credencial y su estado", () => {
  const harness = boot();
  harness.receive(SANTANDER_CARDS);

  const options = harness.options("cred-provider");
  assert.equal(options.length, 1);
  assert.equal(options[0].value, "santander");
  assert.equal(options[0].text, "Santander · Guardadas ✓");
  // MercadoPago requires no credential, so it is not offered a secret field.
  assert.equal(options.some((option) => option.value === "mercadopago"), false);

  assert.equal(harness.el("credentials-form").hidden, false);
  assert.equal(harness.el("credentials-none").hidden, true);
  assert.equal(harness.el("creds-state").textContent, "Guardadas ✓");
  assert.equal(harness.el("dni").disabled, false);
  assert.match(harness.el("creds-path").textContent, /credentials-santander\.bin$/);
});

check("el estado guardado del banco sale del payload", () => {
  const harness = boot();
  harness.receive({
    ...SANTANDER_CARDS,
    hasCredentials: false,
    credentialsProviders: [{ id: "santander", name: "Santander", has: false }],
  });

  assert.equal(harness.options("cred-provider")[0].text, "Santander · Sin credenciales");
  assert.equal(harness.el("creds-state").textContent, "Sin credenciales");
  assert.match(harness.el("status").textContent, /Santander · Sin credenciales cargadas/);
});

check("cambiar a un banco sin tarjetas en caché deja el placeholder, no una excepción", () => {
  const harness = boot();
  harness.receive(SANTANDER_CARDS);

  harness.el("provider").value = "mercadopago";
  harness.el("provider").dispatch("change");

  assert.deepEqual(harness.settings().at(-1), { provider: "mercadopago", cardId: "", accent: "#ec0000" });
  assert.deepEqual(harness.messages().at(-1), { type: "get-cards", provider: "mercadopago" });

  harness.receive(MERCADOPAGO_CARDS);

  const cards = harness.options("card");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].value, "");
  assert.equal(cards[0].text, "Sin tarjetas en caché");
  assert.equal(harness.el("card").disabled, true);
  assert.equal(harness.el("card").value, "");

  // The form is replaced, not left asking for a secret this bank does not use.
  assert.equal(harness.el("credentials-form").hidden, true);
  assert.equal(harness.el("credentials-none").hidden, false);
  assert.equal(harness.el("credentials-none").textContent, "No requiere credenciales");
  assert.equal(harness.el("dni").disabled, true);
  // renderStatus runs last: reaching it proves the render path completed without throwing.
  assert.match(harness.el("status").textContent, /MercadoPago · Sin datos todavía/);
});

check("cada frame de setSettings lleva { provider, cardId, accent }", () => {
  const harness = boot();
  harness.receive(SANTANDER_CARDS);

  harness.el("card").value = "card-visa";
  harness.el("card").dispatch("change");
  harness.document.swatches[2].dispatch("click");
  harness.el("provider").value = "mercadopago";
  harness.el("provider").dispatch("change");
  harness.receive(MERCADOPAGO_CARDS);

  const frames = harness.settings();
  assert.equal(frames.length >= 3, true, `hubo ${frames.length} frames de setSettings`);
  for (const frame of frames) {
    assert.deepEqual(Object.keys(frame).sort(), ["accent", "cardId", "provider"]);
    assert.equal(typeof frame.provider, "string");
    assert.equal(typeof frame.cardId, "string");
    assert.match(frame.accent, /^#[0-9a-f]{6}$/i);
  }
  assert.deepEqual(frames.at(-1), { provider: "mercadopago", cardId: "", accent: "#2ecc71" });
});

check("la respuesta de credenciales refleja el banco y su mensaje", () => {
  const harness = boot();
  harness.receive(SANTANDER_CARDS);

  harness.receive({
    type: "credentials",
    provider: "santander",
    ok: true,
    hasCredentials: false,
    credentialsProviders: [{ id: "santander", name: "Santander", has: false }],
    message: "Credenciales de Santander borradas.",
  });

  assert.equal(harness.options("cred-provider")[0].text, "Santander · Sin credenciales");
  assert.equal(harness.el("creds-state").textContent, "Sin credenciales");
  assert.equal(harness.el("creds").textContent, "Credenciales de Santander borradas.");
  assert.match(harness.el("status").textContent, /Santander · Sin credenciales cargadas/);
});

check("Guardar y Borrar mandan el banco elegido en Credenciales de", () => {
  const harness = boot();
  harness.receive(SANTANDER_CARDS);

  harness.el("dni").value = "30111222";
  harness.el("usuario").value = "persona";
  harness.el("clave").value = "secreto";
  harness.el("save").dispatch("click");

  const saved = harness.messages().at(-1);
  assert.deepEqual(saved, {
    type: "save-credentials",
    provider: "santander",
    dni: "30111222",
    usuario: "persona",
    clave: "secreto",
  });
  // The password never stays in the DOM.
  assert.equal(harness.el("clave").value, "");

  harness.el("clear").dispatch("click");
  assert.deepEqual(harness.messages().at(-1), { type: "clear-credentials", provider: "santander" });
});

check("un payload vacío o ausente no rompe el render", () => {
  const harness = boot();
  harness.receive(SANTANDER_CARDS);

  // An exception in the render path leaves both dropdowns empty, so the observable proof that a
  // render finished is the state it writes at its end: the status block, and the disabled flag after
  // the options.
  harness.el("status").textContent = "marcador";
  harness.socket.receive({ type: "cards" });

  assert.notEqual(harness.el("status").textContent, "marcador", "el render no llegó al final");
  assert.match(harness.el("status").textContent, /Sin datos todavía/);
  assert.equal(harness.el("provider").disabled, true, "renderProviders no terminó");
  assert.equal(harness.options("provider").length, 0);
  assert.equal(harness.options("card").length, 1);
  assert.equal(harness.options("card")[0].text, "Sin tarjetas en caché");

  // A message with no payload at all, and an empty object, are both no-ops that must not throw.
  const status = harness.el("status").textContent;
  harness.socket.receive();
  harness.socket.receive({});
  assert.equal(harness.el("status").textContent, status);

  // And the panel still works afterwards.
  harness.receive(SANTANDER_CARDS);
  assert.equal(harness.options("provider").length, 2);
  assert.equal(harness.options("card").length, 3);
  assert.equal(harness.options("cred-provider").length, 1);
});

if (failures > 0) {
  console.error(`\n${failures} comprobación(es) del inspector fallaron.`);
  process.exit(1);
}
console.log(`\nTodas las comprobaciones del inspector pasaron (${checks}).`);
