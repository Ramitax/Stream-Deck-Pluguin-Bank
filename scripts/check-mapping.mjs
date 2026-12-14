/**
 * Fixture-based checks for the Santander read path.
 *
 * The reads run inside the page: the bank answers 401 to the very same token from Node and 200 from
 * `page.fetch()` inside the tab, so what has to be proven is the script ego-browser runs. It is
 * exported as source and driven below with a stubbed TaskSpace and a stubbed `page.fetch`: fixtures
 * only, no browser, no network, no bank.
 *
 * Two layers:
 *  - the page script: credit filter, sequential limits, exact URLs, the cap of six cards, and one
 *    payload line that never carries the token;
 *  - `parseReadPayload`: the same payload turned into the typed result the plugin consumes.
 *
 * Run `npm run build` first.
 *
 *   node scripts/check-mapping.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const bin = (name) =>
  pathToFileURL(path.join(root, "com.ramiro.santandercards.sdPlugin", "bin", name)).href;

const { sessionScript } = await import(bin("core/session.js"));
const { parseReadPayload } = await import(bin("core/santander.js"));
// The bank under test is Santander: the round takes it as an argument.
const { santander } = await import(bin("providers/santander.js"));

const HOST = "www2.personas.santander.com.ar";
const CARDS = "/obp-servicios/bff/cards/cards";
const ACCEPT = "application/json, text/plain, */*";
/** Three parts but not JSON in the middle: `isTokenFresh` lets the server decide, like the plugin. */
const TOKEN = "RAW.JWT.VALUE";

const base64url = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const jwtWithExp = (offsetSeconds) => `header.${base64url({ exp: Math.floor(Date.now() / 1000) + offsetSeconds })}.sig`;

// --- fixtures -------------------------------------------------------------------------------

function card(id, idHash, lastFour, brand, extra = {}) {
  return {
    id,
    idHash,
    lastFourNumbers: lastFour,
    brand,
    product: "Signature",
    embossedName: "R RAMIREZ",
    isDebit: false,
    enabled: true,
    accountId: "a1",
    ...extra,
  };
}

/** Two credit cards, one disabled credit card and one debit card. */
const creditCards = [
  card("c1", "hash/one", "4242", "VISA"),
  card("c2", "hash-two", "1234", "AMEX"),
  card("c3", "hash-three", "1111", "VISA", { enabled: false }),
  card("d1", "hash-debit", "2222", "VISA", { isDebit: true }),
];

const limits = {
  c1: {
    statementClosingDate: "2026-12-18",
    paymentDueDate: "2027-01-07",
    isUnified: false,
    currentBalance: [
      { currency: "USD", value: 120.5 },
      { currency: "ARS", value: 1234567.89 },
    ],
    buyLimit: 900000,
  },
  c2: {
    statementClosingDate: "2026-12-28",
    paymentDueDate: "2027-01-15",
    isUnified: false,
    currentBalance: [{ currency: "USD", value: 40 }],
    buyLimit: 500000,
  },
};

const expectedCards = [
  {
    cardId: "c1",
    idHash: "hash/one",
    label: "VISA 4242",
    lastFour: "4242",
    brand: "VISA",
    closingDate: "2026-12-18",
    dueDate: "2027-01-07",
    balanceArs: 1234567.89,
  },
  {
    cardId: "c2",
    idHash: "hash-two",
    label: "AMEX 1234",
    lastFour: "1234",
    brand: "AMEX",
    closingDate: "2026-12-28",
    dueDate: "2027-01-15",
    balanceArs: null,
  },
];

const bankTab = (url = `https://${HOST}/personas/tarjetas`) => [{ url, label: "p1" }];

function limitsPath(id, idHash) {
  return `${CARDS}/${encodeURIComponent(id)}/limits?idHash=${encodeURIComponent(idHash)}`;
}

function baseFixture(overrides = {}) {
  return {
    spaces: [{ name: "main", ownership: "user" }],
    tabs: { main: bankTab() },
    jwt: TOKEN,
    routes: {
      [CARDS]: [200, { cards: creditCards, inactiveCardsCount: 1 }],
      [limitsPath("c1", "hash/one")]: [200, limits.c1],
      [limitsPath("c2", "hash-two")]: [200, limits.c2],
    },
    ...overrides,
  };
}

// --- harness ---------------------------------------------------------------------------------

/**
 * Runs the plugin's own ego script in a child Node process with the runtime globals ego-browser
 * provides replaced by fixtures. No browser opens, no token is real and the bank is never reached.
 */
function harnessSource(fixture) {
  return `import fs from "node:fs";
import { pathToFileURL } from "node:url";

const scriptFile = process.argv[2];
const callsFile = process.argv[3];
const FIXTURE = ${JSON.stringify(fixture)};
const calls = [];

function response(status, body) {
  return {
    status: status,
    ok: status >= 200 && status < 300,
    json: async function () { return body; },
    text: async function () { return JSON.stringify(body); },
  };
}

function page() {
  return {
    evaluate: async function () { return FIXTURE.jwt; },
    fetch: async function (target, init) {
      const headers = (init && init.headers) || {};
      calls.push({
        target: target,
        authorization: headers.Authorization,
        accept: headers.Accept,
        timeout: init && init.timeout,
      });
      const route = FIXTURE.routes[target];
      if (!route) return response(404, { message: "ruta inesperada" });
      return response(route[0], route[1]);
    },
  };
}

function owner(name) {
  return {
    tabs: async function () { return FIXTURE.tabs[name] || []; },
    page: function () { return page(); },
  };
}

globalThis.listTaskSpaces = async function () { return FIXTURE.spaces; };
globalThis.claimTaskSpace = async function (name) { return owner(name); };
globalThis.takeOverTaskSpace = async function (name) { return owner(name); };
globalThis.useTaskSpace = async function (name) { return owner(name); };

await import(pathToFileURL(scriptFile).href);
fs.writeFileSync(callsFile, JSON.stringify(calls), "utf8");
`;
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "santander-mapping-"));
let scenarios = 0;

function runScript(fixture, withReads = true) {
  scenarios += 1;
  const scriptFile = path.join(tempDir, `script-${scenarios}.mjs`);
  const harnessFile = path.join(tempDir, `harness-${scenarios}.mjs`);
  const callsFile = path.join(tempDir, `calls-${scenarios}.json`);
  fs.writeFileSync(scriptFile, sessionScript(santander, withReads), "utf8");
  fs.writeFileSync(harnessFile, harnessSource(fixture), "utf8");

  let stdout;
  try {
    stdout = execFileSync(process.execPath, [harnessFile, scriptFile, callsFile], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`la ronda de ego falló: ${String(error.stderr ?? error.message).slice(0, 500)}`);
  }

  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1] ?? "";
  const calls = fs.existsSync(callsFile) ? JSON.parse(fs.readFileSync(callsFile, "utf8")) : [];
  return { payload: JSON.parse(last), line: last, calls };
}

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`ok ${checks} - ${name}`);
}

try {
  // 1. The happy path: credit cards only, mapped inside the page.
  const ok = runScript(baseFixture());

  check("la ronda trae solo tarjetas de crédito habilitadas, con fechas y saldo ARS", () => {
    assert.equal(ok.payload.reason, "ok");
    assert.deepEqual(ok.payload.cards, expectedCards);
    assert.deepEqual(ok.payload.counts, { credit: 2, fetched: 2 });
    assert.equal(ok.payload.error, null);
  });

  check("el payload emitido lleva token: null y ningún campo de más", () => {
    assert.deepEqual(Object.keys(ok.payload).sort(), ["cards", "counts", "error", "reason", "token"]);
    assert.equal(ok.payload.token, null);
    assert.equal(ok.line.includes(TOKEN), false);
  });

  check("cada lectura corre en la página, con el token crudo y el Accept del banco", () => {
    assert.equal(ok.calls.length, 3);
    for (const call of ok.calls) {
      assert.equal(call.authorization, TOKEN);
      assert.equal(call.accept, ACCEPT);
      assert.equal(call.timeout, 15_000);
    }
    assert.equal(ok.calls[0].target, CARDS);
  });

  check("los límites se piden de a uno y con idHash url-encoded", () => {
    assert.deepEqual(
      ok.calls.slice(1).map((call) => call.target),
      [limitsPath("c1", "hash/one"), limitsPath("c2", "hash-two")]
    );
    // The disabled credit card and the debit card never ask for limits.
    const requested = ok.calls.map((call) => call.target).join(" ");
    assert.equal(requested.includes("/c3/limits"), false);
    assert.equal(requested.includes("/d1/limits"), false);
  });

  // 2. The cap: at most six credit cards, one round each.
  const seven = [];
  const sevenRoutes = { [CARDS]: [200, { cards: [] }] };
  for (let index = 1; index <= 7; index += 1) {
    const id = `x${index}`;
    const idHash = `hh${index}`;
    seven.push(card(id, idHash, `100${index}`, "VISA"));
    sevenRoutes[limitsPath(id, idHash)] = [200, limits.c2];
  }
  sevenRoutes[CARDS] = [200, { cards: seven }];
  const capped = runScript(baseFixture({ routes: sevenRoutes }));

  check("se leen como mucho seis tarjetas, aunque el banco liste más", () => {
    assert.equal(capped.payload.reason, "ok");
    assert.deepEqual(capped.payload.counts, { credit: 7, fetched: 6 });
    assert.equal(capped.payload.cards.length, 6);
    assert.equal(capped.calls.length, 7);
  });

  // 3. The API's own answers.
  const unauthorized = runScript(
    baseFixture({ routes: { [CARDS]: [401, { message: "unauthorized" }] } })
  );

  check("un 401 del listado termina en api-unauthorized", () => {
    assert.equal(unauthorized.payload.reason, "api-unauthorized");
    assert.deepEqual(unauthorized.payload.cards, []);
    assert.deepEqual(unauthorized.payload.counts, { credit: 0, fetched: 0 });
  });

  const unauthorizedLimits = runScript(
    baseFixture({
      routes: {
        [CARDS]: [200, { cards: creditCards }],
        [limitsPath("c1", "hash/one")]: [401, { message: "unauthorized" }],
      },
    })
  );

  check("un 401 en los límites corta la ronda y no pide la tarjeta siguiente", () => {
    assert.equal(unauthorizedLimits.payload.reason, "api-unauthorized");
    assert.equal(unauthorizedLimits.calls.length, 2);
  });

  const failedLimits = runScript(
    baseFixture({
      routes: {
        [CARDS]: [200, { cards: creditCards }],
        [limitsPath("c1", "hash/one")]: [200, limits.c1],
        [limitsPath("c2", "hash-two")]: [500, { message: "boom" }],
      },
    })
  );

  check("una tarjeta ilegible no descarta las demás y deja el detalle", () => {
    assert.equal(failedLimits.payload.reason, "ok");
    assert.deepEqual(failedLimits.payload.cards, [expectedCards[0]]);
    assert.deepEqual(failedLimits.payload.counts, { credit: 2, fetched: 1 });
    assert.equal(failedLimits.payload.error, "http-500");
  });

  const noCredit = runScript(
    baseFixture({ routes: { [CARDS]: [200, { cards: [creditCards[2], creditCards[3]] }] } })
  );

  check("sin tarjetas de crédito es un api-error, no una caché vacía", () => {
    assert.equal(noCredit.payload.reason, "api-error");
    assert.equal(noCredit.payload.error, "no-credit-cards");
    assert.deepEqual(noCredit.payload.counts, { credit: 0, fetched: 0 });
  });

  // 4. The session states that never reach the API.
  const noTab = runScript(baseFixture({ tabs: { main: [{ url: "https://example.com/", label: "p1" }] } }));

  check("sin pestaña del banco no se lee nada: no-tab", () => {
    assert.equal(noTab.payload.reason, "no-tab");
    assert.equal(noTab.calls.length, 0);
  });

  const unnamedSpace = runScript(
    baseFixture({ spaces: [{ id: 0 }], tabs: { 0: bankTab() } })
  );

  check("el espacio sin nombre (id 0) también se mira", () => {
    assert.equal(unnamedSpace.payload.reason, "ok");
    assert.equal(unnamedSpace.payload.cards.length, 2);
  });

  const noToken = runScript(baseFixture({ jwt: null }));

  check("una pestaña sin sessionStorage.jwt es no-token y no lee nada", () => {
    assert.equal(noToken.payload.reason, "no-token");
    assert.equal(noToken.calls.length, 0);
  });

  const stale = runScript(baseFixture({ jwt: jwtWithExp(-3600) }));

  check("un JWT vencido es stale y no se usa para leer", () => {
    assert.equal(stale.payload.reason, "stale");
    assert.equal(stale.calls.length, 0);
  });

  // 5. The probe the inspector uses: same round, no reads.
  const probe = runScript(baseFixture(), false);

  check("la ronda de sondeo sólo mira si hay sesión: no lee tarjetas", () => {
    assert.equal(probe.payload.reason, "ok");
    assert.deepEqual(probe.payload.cards, []);
    assert.equal(probe.calls.length, 0);
    assert.equal(probe.line.includes(TOKEN), false);
  });

  // 6. The Node side: payload in, typed result out.
  check("parseReadPayload conserva tarjetas, conteos y detalle", () => {
    const result = parseReadPayload(ok.payload);
    assert.equal(result.reason, "ok");
    assert.deepEqual(result.cards, expectedCards);
    assert.deepEqual(result.counts, { credit: 2, fetched: 2 });
    assert.equal(result.error, null);
  });

  check("parseReadPayload traduce el código de error a un detalle en español", () => {
    const result = parseReadPayload(failedLimits.payload);
    assert.equal(result.reason, "ok");
    assert.equal(result.cards.length, 1);
    assert.equal(result.error, "Santander respondió HTTP 500");

    const empty = parseReadPayload(noCredit.payload);
    assert.equal(empty.error, "la respuesta no trajo tarjetas de crédito habilitadas");
  });

  check("parseReadPayload ignora el token aunque el payload lo trajera", () => {
    const result = parseReadPayload({ reason: "ok", token: "SECRETO", cards: [], counts: {}, error: null });
    assert.equal(Object.prototype.hasOwnProperty.call(result, "token"), false);
  });

  check("un reason desconocido no se inventa un éxito", () => {
    assert.equal(parseReadPayload({ reason: "otra-cosa" }).reason, "ego-error");
    assert.equal(parseReadPayload({}).reason, "ego-error");
  });

  check("las tarjetas sin id/idHash se descartan y un saldo no numérico es null", () => {
    const result = parseReadPayload({
      reason: "ok",
      cards: [
        { cardId: "c1", idHash: "h1", label: "VISA 4242", lastFour: "4242", brand: "VISA", closingDate: "2026-12-18", dueDate: "2027-01-07", balanceArs: "mucho" },
        { idHash: "sin-id" },
        "no-es-una-tarjeta",
      ],
      counts: { credit: 1, fetched: 1 },
      error: null,
    });
    assert.equal(result.cards.length, 1);
    assert.equal(result.cards[0].balanceArs, null);
    assert.equal(result.cards[0].closingDate, "2026-12-18");
  });
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

console.log(`\nTodas las comprobaciones pasaron (${checks}).`);
