// Test de las reglas del bypass (sin red, sin browser): node scripts/playwright-vercel-bypass/init-page.test.mjs
// El recorrido completo con el browser es `node scripts/playwright-vercel-bypass/check.mjs selftest`.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { compileRules, isClosedOrDisposed, previewOriginPattern, safeErrorMessage } = require("./init-page.cjs");

const TEAM = "your-team";
const u = (s) => new URL(s);

// --- hosts de deployment de un proyecto (formatos de Vercel) ---
{
  const re = previewOriginPattern("acme-app", TEAM);
  const yes = [
    "https://acme-app-a1b2c3d4e-your-team.vercel.app",
    "https://acme-app-git-feature-0a1b2c-your-team.vercel.app",
    "https://acme-app-git-main-your-team.vercel.app",
    "https://acme-app-a1b2c3d4e-your-team.vercel.app:443/x?y=1",
  ];
  for (const s of yes) assert.ok(re.test(u(s).origin), `debería matchear: ${s}`);
  const no = [
    "https://acme.example",                                                         // dominio propio (prod)
    "https://www.acme.example",
    "https://acme-app.vercel.app",                                  // alias de producción
    "https://acme-app-your-team.vercel.app",              // alias de producción del team
    "http://acme-app-a1b2c3d4e-your-team.vercel.app",     // sin TLS
    "https://acme-app-a1b2c3d4e-your-team.vercel.app:8443",
    "https://acme-app-a1b2c3d4e-otro-team.vercel.app",              // otro team
    "https://acme-app-old-a1b2c3d4e-your-team.vercel.app", // otro proyecto con prefijo igual
    "https://x.acme-app-a1b2c3d4e-your-team.vercel.app",
    "https://acme-app-a1b2c3d4e-your-team.vercel.app.evil.com",
    "https://vercel.com/sso-api",
    "https://vercel.live",
    "https://www.googletagmanager.com",
    "https://beta-app-f5g6h7j8k-your-team.vercel.app",                 // otro proyecto del team
  ];
  for (const s of no) assert.ok(!re.test(u(s).origin), `NO debería matchear: ${s}`);
}

// --- compileRules: solo nombres en el JSON, el secreto sale del env ---
{
  const raw = JSON.stringify([
    { project: "acme-site", teamSlug: TEAM, secretVar: "VERCEL_PREVIEW_BYPASS_ACME_SITE" },
    { project: "acme-docs", teamSlug: TEAM, secretVar: "VERCEL_PREVIEW_BYPASS_ACME_DOCS" },
  ]);
  const { rules, problems } = compileRules(raw, { VERCEL_PREVIEW_BYPASS_ACME_SITE: "  s1  " });
  assert.equal(rules.length, 1);
  assert.equal(rules[0].name, "acme-site");
  assert.equal(rules[0].secret, "s1");
  assert.ok(rules[0].matches(u("https://acme-site-k1l2m3n4p-your-team.vercel.app/")));
  assert.ok(!rules[0].matches(u("https://acme-docs-q5r6s7t8u-your-team.vercel.app/")));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /acme-docs: VERCEL_PREVIEW_BYPASS_ACME_DOCS vacío/);
}
{
  // Nada configurado: ninguna regla y ningún ruido.
  assert.deepEqual(compileRules(undefined, {}), { rules: [], problems: [] });
  assert.deepEqual(compileRules("", {}), { rules: [], problems: [] });
  // JSON roto o con forma rara: ninguna regla, con aviso.
  assert.equal(compileRules("{", {}).rules.length, 0);
  assert.equal(compileRules('{"a":1}', {}).problems.length, 1);
  // Nombres que podrían romper el regex o apuntar a otra var: se saltean.
  const bad = JSON.stringify([
    { project: "acme-app.*", teamSlug: TEAM, secretVar: "VERCEL_PREVIEW_BYPASS_X" },
    { project: "beta-app", teamSlug: "your-team\\.vercel\\.app|", secretVar: "VERCEL_PREVIEW_BYPASS_X" },
    { project: "beta-app", teamSlug: TEAM, secretVar: "LINEAR_API_KEY" },
  ]);
  const r = compileRules(bad, { VERCEL_PREVIEW_BYPASS_X: "valor-x", LINEAR_API_KEY: "valor-linear" });
  assert.equal(r.rules.length, 0);
  assert.equal(r.problems.length, 3);
  for (const p of r.problems) assert.ok(!p.includes("valor-"), "un aviso nunca lleva un valor del env");
}

// --- los mensajes de error no llevan el secreto ---
{
  const rules = [{ secret: "s3cr3t-value" }];
  const err = new Error("apiRequestContext.fetch: connect ECONNREFUSED\nCall log:\n  - x-vercel-protection-bypass: s3cr3t-value");
  const msg = safeErrorMessage(err, rules);
  assert.ok(!msg.includes("s3cr3t-value"));
  assert.ok(!msg.includes("Call log"));
  assert.equal(safeErrorMessage(new Error("fallo con s3cr3t-value adentro"), rules), "fallo con [redacted] adentro");
}

// --- requests cortados al cerrar o navegar: no se anotan como fallas del bypass ---
{
  assert.ok(isClosedOrDisposed("route.fetch: route.fetch: Target page, context or browser has been closed"));
  assert.ok(isClosedOrDisposed("route.fulfill: Fetch response has been disposed"));
  assert.ok(!isClosedOrDisposed("apiRequestContext.fetch: getaddrinfo ENOTFOUND x.vercel.app"));
  assert.ok(!isClosedOrDisposed("Timeout 30000ms exceeded"));
}

console.log("init-page.test: OK");
