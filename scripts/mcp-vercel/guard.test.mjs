// Test del guard (sin red, sin token): node guard.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  aggregateCharges,
  billingDays,
  billingQueryWindow,
  parseChargesJsonl,
  BILLING_MAX_BYTES,
  cleanPath,
  errorSignature,
  isAllowedProjectId,
  normLevels,
  normStatus,
  parseProjects,
  parseTime,
  pickDeployment,
  pickDeploymentDetail,
  pickLogRow,
  redact,
  resolveProject,
  DEPLOYMENT_ID_RE,
} from "./guard.mjs";

// Ids inventados, armados por partes: un literal entero con forma de id real de Vercel hace
// saltar los chequeos de anonimización del template.
const P = "prj" + "_";
const D = "dpl" + "_";
const A = P + "FAKEsiteAAAAAAAAAAAAAAAAAAA";
const B = P + "FAKEappBBBBBBBBBBBBBBBBBBBB";
const OTHER = P + "FAKEotherCCCCCCCCCCCCCCCCCC";
const DPL = D + "FAKEdeployDDDDDDDDDDDDDDDDD";

// --- pin de proyectos ---
{
  const p = parseProjects({ VERCEL_PROJECTS: `site=${A};app=${B}` });
  assert.deepEqual([...p], [["site", A], ["app", B]]);
  assert.deepEqual(resolveProject(undefined, p), { key: "site", id: A });
  assert.deepEqual(resolveProject("APP", p), { key: "app", id: B });
  assert.deepEqual(resolveProject(B, p), { key: "app", id: B });
  assert.throws(() => resolveProject(OTHER, p), /fuera del alcance/);
  assert.throws(() => resolveProject("portal", p), /fuera del alcance/);
  assert.equal(isAllowedProjectId(A, p), true);
  assert.equal(isAllowedProjectId(OTHER, p), false);
  assert.equal(isAllowedProjectId(undefined, p), false);
}
// coma como separador, basura ignorada, id legado
assert.deepEqual([...parseProjects({ VERCEL_PROJECTS: `site=${A}, x=no-es-un-id, ../env=${B}` })], [["site", A]]);
assert.deepEqual([...parseProjects({ VERCEL_PROJECT_ID: A })], [["default", A]]);
assert.deepEqual([...parseProjects({ VERCEL_PROJECTS: `site=${A}`, VERCEL_PROJECT_ID: B })], [["site", A]]);
assert.equal(parseProjects({}).size, 0);
assert.throws(() => resolveProject(undefined, new Map()), /no configurada/);

// --- ids: nada que pueda cambiar el path de la API ---
for (const bad of [D + "abc/../../v9/projects/x/env", D + "abcdefghij?decrypt=true", A, "", D]) {
  assert.equal(DEPLOYMENT_ID_RE.test(bad), false, bad);
}
assert.equal(DEPLOYMENT_ID_RE.test(DPL), true);

// --- tiempos, niveles, status ---
{
  const now = Date.UTC(2026, 9, 6, 12, 0, 0);
  assert.equal(parseTime("30m", now), now - 30 * 60e3);
  assert.equal(parseTime("6h", now), now - 6 * 3600e3);
  assert.equal(parseTime("1d", now), now - 86400e3);
  assert.equal(parseTime("now", now), now);
  assert.equal(parseTime("2026-10-06T10:00:00Z", now), Date.UTC(2026, 9, 6, 10));
  assert.equal(parseTime(String(now), now), now);
  assert.throws(() => parseTime("ayer", now), /inválido/);
}
assert.deepEqual(normLevels(["error", "warning", "ERROR"]), ["error", "warn"]);
assert.deepEqual(normLevels("error,fatal"), ["error", "fatal"]);
assert.deepEqual(normLevels(undefined), []);
assert.throws(() => normLevels(["debug"]), /nivel inválido/);
assert.equal(normStatus("5XX"), "5xx");
assert.equal(normStatus(500), "500");
assert.throws(() => normStatus("500&decrypt=true"), /inválido/);
assert.throws(() => normStatus("abc"), /inválido/);

// --- redacción ---
// Los valores con forma de credencial se arman por partes: son inventados, pero un literal
// entero con ese formato hace saltar a los escáneres de secretos del repo.
const fake = (prefix, body = "FAKEfake0000FAKEfake0000FAKE") => prefix + body;
const secretish = [
  ["user ana.perez+test@example.com failed", "[email]"],
  ["GET /unsubscribe/ana%40example.com", "[email]"],
  ["Authorization: Bearer abcDEF1234567890xyz", "[redacted]"],
  [`jwt ${fake("ey", "JFAKEfake000")}.${fake("ey", "JFAKEfake111")}.FAKEsignature`, "[jwt]"],
  [`key ${fake("sk_" + "live_")}`, "[stripe-key]"],
  [`${fake("rk_" + "live_")} leaked`, "[stripe-key]"],
  [fake("wh" + "sec_"), "[webhook-secret]"],
  [fake("sb_" + "secret_"), "[supabase-key]"],
  [fake("vc" + "p_"), "[vercel-token]"],
  [fake("gh" + "p_"), "[github-token]"],
  ["password=hunter2hunter2", "[redacted]"],
  ['{"api_key":"abcdef123456"}', "[redacted]"],
  ["from 203.0.113.56 blocked", "[ip]"],
];
for (const [input, marker] of secretish) {
  const out = redact(input);
  assert.ok(out.includes(marker), `${input} → ${out}`);
}
assert.ok(!redact("ana.perez@example.com").includes("example.com"));
assert.ok(!redact("Bearer abcDEF1234567890xyz").includes("abcDEF"));
assert.equal(redact("TypeError: Cannot read properties of undefined (reading 'id')"), "TypeError: Cannot read properties of undefined (reading 'id')");
assert.equal(cleanPath("/api/auth/callback?code=SECRET123&state=x#frag"), "/api/auth/callback");
assert.equal(cleanPath("/u/ana@example.com/files"), "/u/[email]/files");

// --- whitelist de salida ---
{
  const row = {
    requestId: "gru1::iad1::abcde-1759750000000-0123456789ab",
    timestamp: "2026-10-06T04:14:38.038Z",
    requestMethod: "GET",
    requestPath: "/api/x?token=abc",
    statusCode: 500,
    route: "/api/x",
    environment: "production",
    deploymentId: DPL,
    hasFunctionCrashed: true,
    requestDurationMs: 123.7,
    clientUserAgent: "Mozilla/5.0 SECRETUA",
    requestSearchParams: { token: "abc" },
    clientIpCountry: "AR",
    asnName: "SOME-ISP",
    sessionId: "sess_1",
    requestReferer: "https://example.com/?email=a@b.example",
    botName: "GPTBot",
    botCategory: "ai_crawler",
    logs: [
      { timestamp: "2026-10-06 04:14:45.244", source: "function", level: "info", message: "start" },
      { timestamp: "2026-10-06 04:14:45.300", source: "function", level: "error", message: "boom for ana@example.com\n  at x" },
    ],
  };
  const picked = pickLogRow(row);
  const json = JSON.stringify(picked);
  for (const leak of ["SECRETUA", "requestSearchParams", "token=abc", "SOME-ISP", "sess_1", "clientIpCountry", "example.com"]) {
    assert.ok(!json.includes(leak), `leak: ${leak}`);
  }
  assert.equal(picked.path, "/api/x");
  assert.equal(picked.crashed, true);
  assert.equal(picked.durationMs, 124);
  assert.deepEqual(picked.bot, { name: "GPTBot", category: "ai_crawler" });
  assert.equal(picked.logs.length, 2);
  assert.equal(pickLogRow(row, { levels: ["error"] }).logs.length, 1);
  assert.equal(pickLogRow(row, { maxLines: 1 }).moreLogLines, 1);

  const sig = errorSignature(row);
  assert.equal(sig.level, "error");
  assert.equal(sig.message, "boom for [email]");
  // mismo error con otro id numérico → misma firma
  const a = errorSignature({ logs: [{ level: "error", message: "user 123456 not found" }] });
  const b = errorSignature({ logs: [{ level: "error", message: "user 987654 not found" }] });
  assert.equal(a.key, b.key);
  assert.equal(errorSignature({ logs: [] }).key, "");
}
{
  const raw = {
    id: DPL,
    name: "acme-site",
    readyState: "ERROR",
    target: null,
    created: 1759750000000,
    errorMessage: "Command \"npm run build\" exited with 1",
    env: ["PAYLOAD_API_KEY", "RESEND_API_KEY"],
    build: { env: ["PAYLOAD_DATABASE_URL"] },
    projectSettings: { buildCommand: "x" },
    oidcTokenClaims: { sub: "x" },
    meta: { githubCommitSha: "0123456789abcdef0123", githubCommitMessage: "fix: algo\n\ncuerpo", githubCommitRef: "cody/ACM-1", githubCommitAuthorEmail: "ana@example.com", githubCommitAuthorLogin: "acme-dev" },
    crons: [{ path: "/api/cron/rescore", schedule: "0 6 * * *" }],
  };
  const json = JSON.stringify(pickDeploymentDetail(raw));
  for (const leak of ["PAYLOAD_API_KEY", "PAYLOAD_DATABASE_URL", "projectSettings", "oidcTokenClaims", "example.com", "cuerpo"]) {
    assert.ok(!json.includes(leak), `leak: ${leak}`);
  }
  const d = pickDeployment(raw);
  assert.equal(d.target, "preview");
  assert.equal(d.state, "ERROR");
  assert.equal(d.commit.sha, "0123456789");
  assert.equal(d.commit.message, "fix: algo");
  assert.deepEqual(pickDeploymentDetail(raw).crons, [{ path: "/api/cron/rescore", schedule: "0 6 * * *" }]);
}

// --- facturación: días, ventanas, JSONL y agregado ---
{
  const now = Date.parse("2026-10-30T12:00:00Z");
  assert.deepEqual(billingDays({}, now), ["2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29"]);
  assert.deepEqual(billingDays({ since: "2026-10-31", until: "2026-11-01" }, now), ["2026-10-31", "2026-11-01"], "cruza el mes");
  assert.equal(billingDays({ since: "2026-10-01", until: "2026-10-31" }, now).length, 31);
  assert.throws(() => billingDays({ since: "2026-09-01", until: "2026-10-31" }, now), /máximo es 31/);
  assert.throws(() => billingDays({ since: "2026-10-05", until: "2026-10-01" }, now), /anterior/);
  assert.throws(() => billingDays({ since: "2026-02-31" }, now), /since inválido/);
  assert.throws(() => billingDays({ until: "ayer&teamId=otro" }, now), /until inválido/);
  // El período del 25-oct termina el 26-oct a las 07:00 UTC: se pide del 26 al 27.
  assert.deepEqual(billingQueryWindow("2026-10-25"), { from: "2026-10-26T00:00:00.000Z", to: "2026-10-27T00:00:00.000Z" });

  const fine = parseChargesJsonl('{"a":1}\n\n{"a":2}\n');
  assert.equal(fine.records.length, 2);
  assert.equal(fine.truncated, false);
  assert.equal(parseChargesJsonl('{"a":1}\n{"a":').truncated, true, "una línea cortada marca el día");
  assert.equal(parseChargesJsonl("x".repeat(BILLING_MAX_BYTES)).truncated, true, "al borde del tope no es confiable");

  const rec = (day, service, billed, effective, extra = {}) => ({
    ChargePeriodStart: `${day}T07:00:00.000Z`,
    ChargePeriodEnd: new Date(Date.parse(`${day}T07:00:00.000Z`) + 86400e3).toISOString(),
    ChargeCategory: "Usage",
    BilledCost: billed,
    EffectiveCost: effective,
    BillingCurrency: "USD",
    ServiceName: service,
    ServiceCategory: "Vercel Functions",
    ConsumedQuantity: 2,
    ConsumedUnit: "GB",
    RegionName: "São Paulo, Brazil",
    SkuId: "prod_secreto",
    Tags: { ProjectId: OTHER, ProjectName: "proyecto-de-otro-producto" },
    ...extra,
  });
  const s = aggregateCharges([
    rec("2026-10-25", "Fast Origin Transfer", 0.4, 0.4),
    rec("2026-10-25", "Fast Origin Transfer", 0.1, 0.1),
    rec("2026-10-25", "Seats", 0, 0.65),
    rec("2026-10-26", "Fast Origin Transfer", 0.2, 0.2),
    rec("2026-10-26", "Sandbox", 0, 0),
    rec("2026-10-26", "Otra moneda", 9, 9, { BillingCurrency: "eur" }),
  ], Date.parse("2026-10-27T00:00:00Z"));
  assert.deepEqual(s.totals, { records: 5, billedUsd: 0.7, effectiveUsd: 1.35 });
  assert.deepEqual(s.days.map((d) => [d.day, d.billedUsd, d.effectiveUsd]), [["2026-10-25", 0.5, 1.15], ["2026-10-26", 0.2, 0.2]]);
  assert.deepEqual(s.days[0].services.map((x) => x.service), ["Seats", "Fast Origin Transfer"], "por día y por servicio, lo más caro primero");
  assert.equal(s.days[0].open, undefined, "el 25 ya cerró");
  assert.equal(s.days[1].open, true, "el 26 termina el 27 a las 07:00 UTC: sigue abierto");
  const many = aggregateCharges(Array.from({ length: 7 }, (_, n) => rec("2026-10-25", `Servicio ${n}`, n + 1, n + 1)), Date.parse("2026-10-30T00:00:00Z"));
  assert.equal(many.days[0].services.length, 5, "por día, solo los 5 más caros");
  assert.deepEqual(many.days[0].otherServices, { count: 2, billedUsd: 3, effectiveUsd: 3 }, "el resto va sumado");
  assert.equal(many.services.length, 7, "en la ventana van todos");
  assert.deepEqual([s.services[0].service, s.services[0].quantity, s.services[0].unit], ["Fast Origin Transfer", 6, "GB"]);
  assert.equal(s.servicesWithoutCost, 1, "el servicio en cero se cuenta, no se lista");
  assert.deepEqual(s.otherCurrencies, [{ currency: "EUR", records: 1, billedUsd: 9, effectiveUsd: 9 }], "otra moneda no se suma a los dólares");
  const out = JSON.stringify(s);
  for (const leak of ["proyecto-de-otro-producto", OTHER, "prod_secreto", "São Paulo"]) assert.ok(!out.includes(leak), `no puede salir ${leak}`);
}

// --- garantías estáticas de index.mjs: una sola salida a la red, solo GET, sin endpoints de secretos ---
{
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => !/^\s*(\/\/|#!)/.test(l)).join("\n");
  assert.equal((code.match(/\bfetch\(/g) || []).length, 1, "index.mjs debe tener UNA sola llamada a fetch()");
  assert.ok(/method:\s*"GET"/.test(code), "el método tiene que estar fijo en GET");
  assert.ok(!/["'`](POST|PUT|PATCH|DELETE)["'`]/.test(code), "no puede haber otro método HTTP");
  assert.ok(!/\/env\b|decrypt|\/v\d+\/projects\/\$|\/secrets|\/domains|\/v\d+\/teams/.test(code), "no puede haber paths de env vars / proyectos / dominios / teams");
  assert.ok(/redirect:\s*"error"/.test(code), "no se siguen redirects");
}

console.log("guard.test.mjs OK");
