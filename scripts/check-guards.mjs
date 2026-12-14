/**
 * Fixture-based checks for the guards that protect the bank session.
 *
 * Two halves:
 *  - pure functions: stale threshold, cache freshness and the 24 h login window. `canAttemptLogin`
 *    is still exported and still covered here, even though the plugin does not log in;
 *  - the refresh orchestration itself, driven through the compiled modules with the ego-browser
 *    round stubbed out: `refresh({ force: true })` must only read from the Santander session that is
 *    already open in ego lite, must never log in, with or without stored credentials, and must say
 *    one specific thing per reason the round can report.
 *
 * Run `npm run build` first.
 *
 *   node scripts/check-guards.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const binDir = path.join(root, "com.ramiro.santandercards.sdPlugin", "bin", "core");
const load = (name) => import(pathToFileURL(path.join(binDir, name)).href);

// Everything the plugin persists lives under LOCALAPPDATA (see core/paths.ts): point it at a
// throwaway directory so these checks never read or write the real state.json / cache.json.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "santander-guards-"));
process.env.LOCALAPPDATA = tempDir;

// The ego-browser round is stubbed with Node itself: the argv it receives ("nodejs") does not
// exist, so every round fails locally. No browser opens, no token is borrowed, no login is tried
// and the bank is never reached.
process.env.EGO_BROWSER_EXE = process.execPath;

const {
  STALE_DAYS,
  MIN_HOURS_BETWEEN_LOGINS,
  ageDays,
  isStale,
  hoursSince,
  canAttemptLogin,
  readState,
  writeCache,
} = await load("cache.js");
const { cacheFileFor, stateFile, credentialsFile } = await load("paths.js");
const { santander } = await load("../providers/santander.js");

// Santander has its own cache file, so these checks use it and never the legacy single one.
const cacheFile = cacheFileFor("santander");
const { hasCredentials } = await load("credentials.js");
const { refresh, reasonMessage } = await load("refresh.js");
const { runEgo } = await load("session.js");

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`ok ${checks} - ${name}`);
}

async function checkAsync(name, fn) {
  await fn();
  checks += 1;
  console.log(`ok ${checks} - ${name}`);
}

function cacheAt(iso) {
  return { version: 1, refreshedAt: iso, source: "browser-session", cards: [] };
}

const day = 86_400_000;
const now = new Date("2026-02-05T12:00:00.000Z");
const hoursAgo = (hours) => new Date(now.getTime() - hours * 3_600_000).toISOString();

check("constantes del contrato: 35 días y 24 h", () => {
  assert.equal(STALE_DAYS, 35);
  assert.equal(MIN_HOURS_BETWEEN_LOGINS, 24);
});

check("ageDays cuenta días enteros", () => {
  assert.equal(ageDays(new Date(now.getTime() - 34 * day).toISOString(), now), 34);
  assert.equal(ageDays(new Date(now.getTime() - 35 * day).toISOString(), now), 35);
  assert.equal(ageDays("2026-02-04T12:00:00.000Z", now), 1);
  assert.equal(ageDays(now.toISOString(), now), 0);
});

check("una fecha ilegible cuenta como vieja (nunca como fresca)", () => {
  assert.equal(Number.isFinite(ageDays("no-es-fecha", now)), false);
  assert.equal(isStale(cacheAt("no-es-fecha"), now), true);
});

check("isStale: 34 días no, 35 días sí, sin cache no aplica", () => {
  assert.equal(isStale(cacheAt(new Date(now.getTime() - 34 * day).toISOString()), now), false);
  assert.equal(isStale(cacheAt(new Date(now.getTime() - 34.9 * day).toISOString()), now), false);
  assert.equal(isStale(cacheAt(new Date(now.getTime() - 35 * day).toISOString()), now), true);
  assert.equal(isStale(null, now), false);
});

check("hoursSince es exacto (no redondea)", () => {
  assert.equal(hoursSince(hoursAgo(23.9), now), 23.9);
  assert.equal(hoursSince(hoursAgo(24), now), 24);
});

check("canAttemptLogin: primer intento permitido", () => {
  assert.equal(canAttemptLogin({ lastLoginAttemptAt: null, lastLoginResult: null, lastError: null }, now), true);
});

check("canAttemptLogin: bloquea dentro de las 24 h, incluso si el intento falló", () => {
  for (const result of ["ok", "failed", null]) {
    assert.equal(
      canAttemptLogin({ lastLoginAttemptAt: hoursAgo(23.9), lastLoginResult: result, lastError: null }, now),
      false
    );
  }
});

check("canAttemptLogin: habilita a las 24 h exactas", () => {
  assert.equal(
    canAttemptLogin({ lastLoginAttemptAt: hoursAgo(24), lastLoginResult: "failed", lastError: "x" }, now),
    true
  );
});

check("canAttemptLogin: una marca en el futuro también bloquea", () => {
  assert.equal(
    canAttemptLogin({ lastLoginAttemptAt: hoursAgo(-2), lastLoginResult: "ok", lastError: null }, now),
    false
  );
});

// --- reads only, inside the page, and no automated login ------------------------------------

const REASON_MESSAGES = {
  "no-tab": "No encontré una pestaña de Santander abierta en ego lite. Abrila y volvé a intentar.",
  "no-token": "La pestaña de Santander no tiene sesión iniciada. Iniciá sesión en ego lite y volvé a intentar.",
  stale: "La sesión de ego lite está vencida. Volvé a iniciar sesión en esa pestaña y probá de nuevo.",
  "ego-error": "No pude hablar con ego lite. Verificá que esté abierto y volvé a intentar.",
  "api-unauthorized":
    "Santander rechazó la sesión de ego lite. Refrescá esa pestaña (F5) y volvé a intentar.",
};

/** The stub below never reaches ego-browser, so every forced refresh ends here. */
const EGO_ERROR_MESSAGE = REASON_MESSAGES["ego-error"];

/** The state file as it sits on disk, not as the reader normalises it. */
function rawState() {
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}

/** No refresh may ever book a login attempt, whatever the stored credentials are. */
function assertNoLoginBookkeeping(expectedError) {
  const state = rawState();
  assert.equal(state.lastLoginAttemptAt, null, "el refresco no anota un intento de login");
  assert.equal(state.lastLoginResult, null, "el refresco no anota un resultado de login");
  assert.equal(state.lastError, expectedError);
}

try {
  console.log("\nstub de ego-browser");

  const probe = await runEgo("process.stdout.write('stub');");
  checks += 1;
  assert.equal(
    probe.notFound,
    false,
    `EGO_BROWSER_EXE no se usó, así que la ronda caería en los binarios reales: ${probe.stderr.trim().slice(0, 120)}`
  );
  assert.equal(probe.ok, false, "la ronda de prueba no puede completarse");
  console.log(`ok ${checks} - el stub falla antes de llegar a los binarios reales de ego-browser`);

  console.log("\nel refresco nunca inicia sesión");

  await checkAsync("refresh({ force: true }) sin sesión viva y sin credenciales no intenta un login", async () => {
    assert.equal(await hasCredentials("santander"), false, "el fixture arranca sin credenciales");

    const result = await refresh({ force: true, provider: santander });

    assert.equal(result.ok, false);
    assert.equal(result.error, EGO_ERROR_MESSAGE);
    assert.equal(result.hasLiveSession, false, "sin sesión viva, el refresco lo informa");
    // Nothing was fetched, so no cache is written.
    assert.equal(fs.existsSync(cacheFile), false);

    // The guard that matters: the 24 h attempt is still untouched.
    assertNoLoginBookkeeping(EGO_ERROR_MESSAGE);
  });

  await checkAsync("refresh({ force: true }) con una credencial guardada tampoco inicia sesión", async () => {
    // The blob is opaque on purpose: the point is that the file's presence changes nothing. If a
    // login path still existed it would either decrypt this (fails, different message) or spend
    // the attempt (state marker), so either regression is caught below.
    fs.mkdirSync(path.dirname(credentialsFile), { recursive: true });
    fs.writeFileSync(credentialsFile, "blob-dpapi-de-prueba", "utf8");
    assert.equal(await hasCredentials("santander"), true, "para el plugin la credencial está presente");

    const result = await refresh({ force: true, provider: santander });

    assert.equal(result.ok, false);
    assert.equal(result.error, EGO_ERROR_MESSAGE);
    assert.equal(fs.existsSync(cacheFile), false);
    assertNoLoginBookkeeping(EGO_ERROR_MESSAGE);

    fs.rmSync(credentialsFile, { force: true });
  });

  await checkAsync("refresh() lee el lastError guardado y lo reemplaza con el mensaje nuevo", async () => {
    const result = await refresh({ force: true, provider: santander });

    assert.equal(result.ok, false);
    assert.equal(result.error, EGO_ERROR_MESSAGE);
    assert.equal((await readState()).lastError, EGO_ERROR_MESSAGE);
    assertNoLoginBookkeeping(EGO_ERROR_MESSAGE);
  });

  await checkAsync("un refresco sin force sigue sirviendo la caché sin tocar el banco", async () => {
    const card = {
      cardId: "c1",
      idHash: "h1",
      label: "VISA 4242",
      lastFour: "4242",
      brand: "VISA",
      closingDate: "2026-12-18",
      dueDate: "2027-01-07",
      balanceArs: 1234.5,
    };
    await writeCache("santander", {
      version: 1,
      refreshedAt: new Date().toISOString(),
      source: "browser-session",
      cards: [card],
    });

    const result = await refresh({ force: false, provider: santander });

    assert.equal(result.ok, true);
    assert.equal(result.source, "browser-session");
    assert.equal(result.cards?.length, 1);
    assert.equal(result.cards?.[0]?.cardId, "c1");
    // The cache answered on its own: no ego round ran, so nothing is claimed about a live session.
    assert.equal(result.hasLiveSession, null, "sin ronda de ego no se afirma nada sobre la sesión");
    assert.equal((await readState()).lastLoginAttemptAt, null);
  });

  check("cada reason de la ronda tiene su mensaje, y ninguno promete un login", () => {
    for (const [reason, expected] of Object.entries(REASON_MESSAGES)) {
      assert.equal(reasonMessage(reason, null), expected, `mensaje de ${reason}`);
      assert.equal(/iniciar sesi[oó]n autom[aá]ticamente|ingresar con la clave/i.test(expected), false);
    }
    // The one reason that carries a detail from the page.
    assert.equal(reasonMessage("api-error", "HTTP 500"), "No pude leer las tarjetas: HTTP 500.");
    assert.equal(
      reasonMessage("api-error", "la respuesta no se pudo leer."),
      "No pude leer las tarjetas: la respuesta no se pudo leer."
    );
    assert.equal(reasonMessage("api-error", null), "No pude leer las tarjetas: error desconocido.");
    assert.equal(reasonMessage("ok", null), "Datos actualizados.");
  });

  console.log("\nel plugin no tiene camino al login");

  check("ningún módulo del plugin importa ni llama a loginForToken", () => {
    const sources = [];
    const walk = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (entry.name.endsWith(".ts")) {
          sources.push(full);
        }
      }
    };
    walk(path.join(root, "src"));

    assert.equal(sources.length > 0, true, "el escaneo encontró fuentes");
    const offenders = sources
      .filter((file) => path.basename(file) !== "login.ts")
      .filter((file) => /loginForToken|allowLogin/.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(root, file));
    assert.deepEqual(offenders, [], `el plugin no puede llegar al login: ${offenders.join(", ")}`);
  });

  check("el refresco ya no acepta la opción allowLogin", () => {
    const source = fs.readFileSync(path.join(root, "src", "core", "refresh.ts"), "utf8");
    assert.equal(/allowLogin/.test(source), false, "refresh() solo recibe force");
    assert.equal(/loginForToken/.test(source), false, "refresh() no importa el login");
    assert.equal(/releaseSession/.test(source), false, "no hay sesión propia que liberar");
  });

  check("la lectura vive en la página y ningún módulo la hace desde Node", () => {
    const sources = [];
    const walk = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (entry.name.endsWith(".ts")) {
          sources.push(full);
        }
      }
    };
    walk(path.join(root, "src"));
    assert.equal(sources.length > 0, true, "el escaneo encontró fuentes");

    // A bare `fetch(` would be a Node request to the bank, which answers 401; the only allowed form
    // is `page.fetch(`, executed by the tab.
    const nodeFetches = sources
      .filter((file) => /(?<![\w.])fetch\s*\(/.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(root, file));
    assert.deepEqual(nodeFetches, [], `nadie llama al banco desde Node: ${nodeFetches.join(", ")}`);
    const pageFetches = fs.readFileSync(path.join(root, "src", "providers", "santander.ts"), "utf8");
    assert.match(pageFetches, /page\.fetch\(/, "la lectura del proveedor usa page.fetch dentro de la pestaña");
    const injectedRead = fs.readFileSync(path.join(root, "src", "core", "page-reads.ts"), "utf8");
    assert.match(injectedRead, /page\.fetch\(/, "el guion inyectado también lee con page.fetch");
  });

  check("la liberación de sesión ya no existe en el módulo de sesión", () => {
    const source = fs.readFileSync(path.join(root, "src", "core", "session.ts"), "utf8");
    assert.equal(/releaseSession|releaseScript/.test(source), false, "el plugin nunca es dueño de una sesión");
    for (const kept of ["isTokenFresh", "runEgo", "runOutput", "lastJsonLine", "readCards", "detectSession"]) {
      assert.equal(source.includes(kept), true, `${kept} sigue disponible`);
    }
    // The token never leaves the page: the only field left for it in the payload is a null.
    assert.equal(/borrowToken|borrowSession/.test(source), false, "ya no se exporta el token");
    assert.match(source, /emit\(\{ reason: reason, token: null,/, "el payload no lleva el token");
  });
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

console.log(`\nTodas las comprobaciones pasaron (${checks}).`);
