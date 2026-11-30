'use strict';
// Init page de Playwright MCP (`--init-page`) para que Qualy abra los previews de Vercel que están
// detrás de Vercel Authentication. Sin esto Qualy solo puede leer el código, y un problema de CSS que
// rompe la pantalla puede pasar como PASS.
//
// Cómo funciona: registra UNA ruta en el contexto del browser que intercepta solo los requests a los
// hosts de deployment de los proyectos de Vercel de esta corrida. Para esos requests hace la llamada
// desde Node (route.fetch) con el header `x-vercel-protection-bypass` y le devuelve la respuesta al
// browser (route.fulfill). Así:
//   - el header va SOLO a esos hosts: nunca a Google Analytics, GTM, fuentes, vercel.live ni a los
//     dominios propios (acme.example, www.acme.example…), que ni siquiera pasan por la ruta;
//   - no sigue redirects (maxRedirects: 0). Con route.continue el header viaja con todo el redirect,
//     también a otro host (medido: un 302 del preview a un tercero le llevó el
//     header), por eso no se usa. Un 3xx a otro host vuelve tal cual al browser, que lo sigue sin
//     header. Un 3xx de NAVEGACIÓN a otro deployment del proyecto (ej. /old → /pricing) se cambia
//     por una página mínima que hace location.replace(destino): el browser sigue un 3xx sin volver
//     a pasar por la ruta (y llegaría sin header al login de Vercel); una navegación nueva sí pasa.
//     Esa página trae `x-preview-bypass-redirect: <status> <destino>` para que se vea el redirect
//     original. Un subrecurso que redirige dentro del preview queda sin header (Next.js cae a una
//     navegación completa, que sí pasa);
//   - el secreto nunca entra al browser: no se pide `x-vercel-set-bypass-cookie` (no hay cookie de
//     bypass) y los headers que ve browser_network_request son los del browser, sin el nuestro.
//
// Env (lo exporta scripts/project.ps1 → Set-ProjectVercelEnv desde project.json → vercel):
//   PLAYWRIGHT_VERCEL_BYPASS_RULES  JSON [{ "project": "acme-app",
//                                   "teamSlug": "your-team",
//                                   "secretVar": "VERCEL_PREVIEW_BYPASS_ACME_APP" }] — solo nombres.
//   VERCEL_PREVIEW_BYPASS_<X>       el secreto de cada proyecto (.env.<slug>). Una regla sin secreto
//                                   se saltea: sus previews siguen pidiendo el login de Vercel.
// Sin reglas no registra nada y el browser queda como antes.
//
// Lo que esto NO protege: Qualy tiene Bash y browser_run_code_unsafe (código arbitrario en este
// mismo proceso), así que podría leer el secreto de su entorno o del .env, como cualquier otra
// credencial del server. La regla de no leerlo está en su prompt. Detalle y rotación:
// docs/vercel-preview-bypass.md.

const HEADER = 'x-vercel-protection-bypass';
const NAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const SECRET_VAR_RE = /^VERCEL_PREVIEW_BYPASS_[A-Z0-9_]+$/;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Hosts de deployment de UN proyecto de Vercel (formatos verificados contra la API de Vercel):
//   deployment: https://<proyecto>-<9 alfanuméricos>-<team>.vercel.app
//   rama:       https://<proyecto>-git-<rama>[-<hash>]-<team>.vercel.app
// No matchea los dominios propios ni los alias de producción (<proyecto>-<team>.vercel.app), ni http,
// ni otro puerto (se compara contra el origin entero).
function previewOriginPattern(project, teamSlug) {
  return new RegExp(
    `^https://${escapeRegExp(project)}-(?:[a-z0-9]{9}|git-[a-z0-9-]+)-${escapeRegExp(teamSlug)}\\.vercel\\.app$`
  );
}

// Arma las reglas desde el JSON de PLAYWRIGHT_VERCEL_BYPASS_RULES y los secretos del env. Devuelve
// también los problemas (sin valores) para dejarlos en el log del MCP.
function compileRules(raw, env) {
  const rules = [];
  const problems = [];
  if (!raw || !raw.trim()) return { rules, problems };
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    problems.push('PLAYWRIGHT_VERCEL_BYPASS_RULES no es JSON válido: no registro ningún bypass');
    return { rules, problems };
  }
  if (!Array.isArray(list)) {
    problems.push('PLAYWRIGHT_VERCEL_BYPASS_RULES no es una lista: no registro ningún bypass');
    return { rules, problems };
  }
  for (const entry of list) {
    const project = entry && entry.project;
    const teamSlug = entry && entry.teamSlug;
    const secretVar = entry && entry.secretVar;
    if (typeof project !== 'string' || !NAME_RE.test(project) ||
        typeof teamSlug !== 'string' || !NAME_RE.test(teamSlug) ||
        typeof secretVar !== 'string' || !SECRET_VAR_RE.test(secretVar)) {
      problems.push(`regla inválida (project/teamSlug/secretVar): ${String(project)} — la salteo`);
      continue;
    }
    const secret = typeof env[secretVar] === 'string' ? env[secretVar].trim() : '';
    if (!secret) {
      problems.push(`${project}: ${secretVar} vacío — sus previews siguen detrás del login de Vercel`);
      continue;
    }
    const origin = previewOriginPattern(project, teamSlug);
    rules.push({ name: project, secretVar, secret, matches: (url) => origin.test(url.origin) });
  }
  return { rules, problems };
}

// Primer renglón del error, con cualquier secreto tapado: el call log de Playwright lista los
// headers del request (incluido el nuestro) y no puede llegar al log ni al agente.
function safeErrorMessage(error, rules) {
  let text = String((error && error.message) || error).split('\n')[0];
  for (const rule of rules) text = text.split(rule.secret).join('[redacted]');
  return text;
}

function isClosedOrDisposed(message) {
  return /Target page, context or browser has been closed|response has been disposed/i.test(message);
}

function defaultLog(line) {
  process.stderr.write(`[vercel-preview-bypass] ${line}\n`);
}

// Página que reemplaza a un 3xx de navegación dentro del preview (ver arriba). `href` sale de
// new URL(), que ya escapa comillas y < >; el replace de < es por las dudas.
function bounceBody(href) {
  const target = JSON.stringify(href).replace(/</g, '\\u003c');
  return `<!doctype html><meta charset="utf-8"><title>Redirect</title><script>location.replace(${target})</script>`;
}

function redirectTarget(response, base) {
  const status = response.status();
  if (status < 300 || status >= 400) return null;
  const location = response.headers().location;
  if (!location) return null;
  try { return new URL(location, base); } catch { return null; }
}

const installedContexts = new WeakSet();

// Registra la ruta en el contexto (una sola vez por contexto: el init page corre en cada pestaña).
// `rules` es la salida de compileRules; el test e2e le pasa reglas propias contra un server local.
async function installBypass(context, rules, log = defaultLog) {
  if (!rules.length || installedContexts.has(context)) return;
  installedContexts.add(context);
  const announced = new Set();
  const ruleFor = (url) => rules.find((rule) => rule.matches(url));

  await context.route((url) => Boolean(ruleFor(url)), async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const rule = ruleFor(url);
    try {
      if (!rule) {
        await route.continue();
        return;
      }
      const response = await route.fetch({
        headers: { ...request.headers(), [HEADER]: rule.secret },
        maxRedirects: 0,
      });
      if (!announced.has(url.host)) {
        announced.add(url.host);
        log(`header enviado a ${url.host} (${rule.name})`);
      }
      const target = redirectTarget(response, url);
      if (target && ruleFor(target) && request.isNavigationRequest()) {
        await route.fulfill({
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-preview-bypass-redirect': `${response.status()} ${target.href}`,
          },
          body: bounceBody(target.href),
        });
        log(`redirect ${response.status()} dentro del preview: ${url.pathname} → ${target.host}${target.pathname}`);
        return;
      }
      await route.fulfill({ response });
    } catch (error) {
      // Un request que seguía en vuelo cuando se cerró la página o se navegó a otra (un prefetch de
      // Next.js, un reporte de CSP) no es una falla del bypass: no se anota.
      const message = safeErrorMessage(error, rules);
      if (!isClosedOrDisposed(message)) log(`no pude traer ${url.host}${url.pathname} con el bypass: ${message}`);
      await route.abort('failed').catch(() => {});
    }
  });
}

let compiled = null;

function rulesFromEnv() {
  if (compiled) return compiled;
  const { rules, problems } = compileRules(process.env.PLAYWRIGHT_VERCEL_BYPASS_RULES, process.env);
  for (const line of problems) defaultLog(line);
  // Fuera del env de este proceso: browser_run_code_unsafe ya no lo encuentra en process.env.
  for (const rule of rules) delete process.env[rule.secretVar];
  compiled = rules;
  return compiled;
}

module.exports = {
  default: async ({ page }) => installBypass(page.context(), rulesFromEnv()),
  compileRules,
  installBypass,
  isClosedOrDisposed,
  previewOriginPattern,
  safeErrorMessage,
};
