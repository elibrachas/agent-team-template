#!/usr/bin/env node
// Chequeo del bypass de previews de Vercel de Qualy (init-page.cjs). Levanta el Playwright MCP con la
// config de Qualy y le habla MCP por stdio, sin dependencias. Nunca imprime el secreto.
//
//   node scripts/playwright-vercel-bypass/check.mjs selftest
//       Dos servers locales: un "preview" que exige el header y un "tercero" (analytics, fuentes).
//       Prueba que el header llega a todos los requests del preview y a ninguno del tercero, que no
//       viaja con un redirect hacia otro host, que el browser no lo ve en sus headers y que no aparece
//       en ninguna salida de las tools. No usa el secreto real.
//
//   node scripts/playwright-vercel-bypass/check.mjs preview <url> --mcp-config <qa.mcp.json>
//       Abre un preview real con la config de Qualy, en mobile (390px) y desktop. Dice si abrió o
//       quedó en el login de Vercel, a qué hosts fue el header y con qué hosts habló la página.
//       El env (secretos + PLAYWRIGHT_VERCEL_BYPASS_RULES) lo arma scripts/check-preview-bypass.ps1.
//
// Sale con 0 si todo dio bien, 1 si algo falló.

import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
const { compileRules } = require("./init-page.cjs");

const HEADER = "x-vercel-protection-bypass";
// Secretos de la corrida, para taparlos si un error llega al catch de abajo.
const knownSecrets = [];
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

// ---------------------------------------------------------------- cliente MCP por stdio
function startMcp(command, args, env) {
  const child = spawn(command, args, {
    cwd: repoRoot,
    env,
    shell: process.platform === "win32", // npx es npx.cmd en Windows
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr = [];
  const transcript = [];
  const pending = new Map();
  let nextId = 1;
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    out += chunk;
    let i;
    while ((i = out.indexOf("\n")) >= 0) {
      const line = out.slice(0, i).trim();
      out = out.slice(i + 1);
      if (!line) continue;
      transcript.push(line);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = msg.id !== undefined && pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    err += chunk;
    let i;
    while ((i = err.indexOf("\n")) >= 0) {
      stderr.push(err.slice(0, i).trimEnd());
      err = err.slice(i + 1);
    }
  });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  const request = (method, params, timeoutMs = 120000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout esperando ${method}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  return {
    stderr,
    transcript,
    async init() {
      await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vercel-preview-bypass-check", version: "1" },
      });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
    },
    async tool(name, args = {}) {
      const result = await request("tools/call", { name, arguments: args });
      const text = (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      return { text, isError: Boolean(result.isError) };
    },
    async close() {
      try { await request("tools/call", { name: "browser_close", arguments: {} }, 15000); } catch {}
      child.stdin.end();
      if (process.platform === "win32") {
        try { execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
      } else {
        child.kill();
      }
    },
  };
}

// Mismo reemplazo de ${VAR} / ${VAR:-default} que hace Claude Code con el .mcp.json.
function expandEnvRefs(value, env) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, fallback) => {
    if (env[name] !== undefined) return env[name];
    if (fallback !== undefined) return fallback;
    throw new Error(`el .mcp.json pide \${${name}} y no está en el entorno`);
  });
}

function playwrightServer(mcpConfigPath) {
  const config = JSON.parse(readFileSync(path.resolve(repoRoot, mcpConfigPath), "utf8").replace(/^﻿/, ""));
  const server = config.mcpServers && config.mcpServers.playwright;
  if (!server) throw new Error(`${mcpConfigPath} no tiene un server 'playwright'`);
  return server;
}

// "1. [GET] https://host/path => [200] OK" → { index, method, url }
function parseRequests(text) {
  const list = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\.\s+\[([A-Z]+)\]\s+(\S+)/);
    if (m) list.push({ index: Number(m[1]), method: m[2], url: m[3] });
  }
  return list;
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return null; }
}

function headerHostsFromLog(stderr) {
  const hosts = new Set();
  for (const line of stderr) {
    const m = line.match(/\[vercel-preview-bypass\] header enviado a (\S+)/);
    if (m) hosts.add(m[1]);
  }
  return [...hosts];
}

function leaked(secrets, mcp) {
  const all = mcp.transcript.join("\n") + "\n" + mcp.stderr.join("\n");
  return secrets.some((s) => s && all.includes(s));
}

function report(checks) {
  let ok = true;
  for (const [passed, label] of checks) {
    console.log(`${passed ? "OK   " : "FALLA"} ${label}`);
    if (!passed) ok = false;
  }
  return ok;
}

// ---------------------------------------------------------------- selftest con servers locales
function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

async function selftest() {
  const secret = `selftest-${randomBytes(16).toString("hex")}`;
  const previewHits = [];
  const thirdHits = [];

  const third = http.createServer((req, res) => {
    thirdHits.push({ url: req.url, header: HEADER in req.headers });
    if (req.url === "/landing") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>Third landing</title><p>afuera del preview</p>");
    } else if (req.url === "/tracker.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end("window.__tracker = true;");
    } else if (req.url === "/font.css") {
      res.writeHead(200, { "content-type": "text/css" });
      res.end("body { font-family: sans-serif; }");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const thirdOrigin = `http://localhost:${await listen(third)}`;

  const preview = http.createServer((req, res) => {
    const authorized = req.headers[HEADER] === secret;
    previewHits.push({ url: req.url, authorized, cookie: req.headers.cookie || "" });
    if (!authorized) {
      res.writeHead(401, { "content-type": "text/html" });
      res.end("<title>Vercel Authentication</title><p>login</p>");
      return;
    }
    if (req.url === "/") {
      // gzip como Vercel: route.fulfill tiene que devolverle al browser el cuerpo ya descomprimido.
      res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip", "set-cookie": "sess=abc; Path=/; HttpOnly" });
      res.end(gzipSync(`<!doctype html><title>Preview OK</title>
<link rel="stylesheet" href="${thirdOrigin}/font.css">
<script src="${thirdOrigin}/tracker.js"></script>
<img src="/pixel.svg" alt="">
<p id="s">cargando</p>
<script>fetch('/api/data').then(r => r.json()).then(j => { document.getElementById('s').textContent = j.v; });</script>`));
    } else if (req.url === "/pixel.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    } else if (req.url === "/api/data") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ v: "datos-ok" }));
    } else if (req.url === "/in") {
      res.writeHead(302, { location: "/cookie" });
      res.end();
    } else if (req.url === "/cookie") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<title>cookie:${/(^|; )sess=abc/.test(req.headers.cookie || "") ? "si" : "no"}</title>`);
    } else if (req.url === "/out") {
      res.writeHead(302, { location: `${thirdOrigin}/landing` });
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const previewOrigin = `http://127.0.0.1:${await listen(preview)}`;

  // Mismos flags (y versión fijada) que el playwright de Qualy; cambia el init page y se suma la
  // config que deja al "tercero" local cargar (ver selftest.config.json).
  const server = playwrightServer("plugins/team-growth/qa.mcp.json");
  const args = [...server.args];
  const at = args.indexOf("--init-page");
  if (at < 0) throw new Error("qa.mcp.json no pasa --init-page");
  args[at + 1] = "scripts/playwright-vercel-bypass/selftest-init-page.cjs";
  args.push("--config", "scripts/playwright-vercel-bypass/selftest.config.json");
  const mcp = startMcp(server.command, args, {
    ...process.env,
    BYPASS_SELFTEST_ORIGIN: previewOrigin,
    BYPASS_SELFTEST_SECRET: secret,
  });

  const checks = [];
  try {
    await mcp.init();
    const home = await mcp.tool("browser_navigate", { url: `${previewOrigin}/` });
    checks.push([home.text.includes("Preview OK"), "el preview abre (no queda en el 401 simulado)"]);
    const data = await mcp.tool("browser_wait_for", { text: "datos-ok" });
    checks.push([!data.isError, "el fetch() de la página al mismo preview también pasa"]);
    const reqs = await mcp.tool("browser_network_requests", { static: true });
    const list = parseRequests(reqs.text);
    const doc = list.find((r) => r.url === `${previewOrigin}/`);
    let docHeaders = "";
    if (doc) docHeaders = (await mcp.tool("browser_network_request", { index: doc.index, part: "request-headers" })).text;
    checks.push([Boolean(doc) && !docHeaders.toLowerCase().includes(HEADER), "browser_network_request no muestra el header en el request del browser"]);
    const inner = await mcp.tool("browser_navigate", { url: `${previewOrigin}/in` });
    checks.push([inner.text.includes("cookie:si"), "un redirect dentro del preview sigue con header, y la cookie del preview viaja"]);
    const outer = await mcp.tool("browser_navigate", { url: `${previewOrigin}/out` });
    checks.push([outer.text.includes("Third landing"), "un redirect a otro host se sigue en el browser"]);
  } finally {
    await mcp.close();
    preview.close();
    third.close();
  }

  const unauthorized = previewHits.filter((h) => !h.authorized).map((h) => h.url);
  checks.push([previewHits.length >= 4 && unauthorized.length === 0, `todos los requests al preview llevaron el header (${previewHits.length} requests${unauthorized.length ? `; sin header: ${unauthorized.join(", ")}` : ""})`]);
  const thirdUrls = thirdHits.map((h) => h.url);
  checks.push([["/font.css", "/tracker.js", "/landing"].every((u) => thirdUrls.includes(u)), `el tercero recibió sus requests (${thirdUrls.join(", ")})`]);
  checks.push([thirdHits.every((h) => !h.header), "ningún request al tercero llevó el header (ni el del redirect)"]);
  const headerHosts = headerHostsFromLog(mcp.stderr);
  checks.push([headerHosts.length === 1 && headerHosts[0] === new URL(previewOrigin).host, `el log del MCP solo nombra al preview: ${headerHosts.join(", ") || "(nada)"}`]);
  checks.push([!leaked([secret], mcp), "el secreto no aparece en ninguna salida del MCP (tools + log)"]);

  const ok = report(checks);
  if (!ok) console.log("\nlog del MCP:\n" + mcp.stderr.map((l) => "  " + l).join("\n"));
  return ok;
}

// ---------------------------------------------------------------- preview real
function looksLikeVercelLogin(text) {
  return /vercel\.com\/(sso-api|login)|Log in to Vercel|Vercel Authentication|Login\s*[–-]\s*Vercel/i.test(text);
}

async function previewCheck(url, mcpConfigPath) {
  const target = new URL(url);
  const server = playwrightServer(mcpConfigPath);
  const env = { ...process.env };
  const serverEnv = {};
  for (const [k, v] of Object.entries(server.env || {})) serverEnv[k] = expandEnvRefs(String(v), env);
  const command = expandEnvRefs(server.command, env);
  const args = server.args.map((a) => expandEnvRefs(String(a), env));

  const { rules, problems } = compileRules(serverEnv.PLAYWRIGHT_VERCEL_BYPASS_RULES ?? env.PLAYWRIGHT_VERCEL_BYPASS_RULES, { ...env, ...serverEnv });
  for (const p of problems) console.log(`aviso: ${p}`);
  const rule = rules.find((r) => r.matches(target));
  console.log(`preview: ${target.host}`);
  console.log(`regla: ${rule ? `${rule.name} (${rule.secretVar}, cargado)` : "ninguna regla con secreto cubre este host"}`);
  const secrets = rules.map((r) => r.secret);
  knownSecrets.push(...secrets);

  // Un preview público (o con la protección apagada) abriría igual sin secreto: sin regla para el
  // host, el chequeo no probaría el bypass y no puede salir OK.
  const checks = [[Boolean(rule), "hay una regla con secreto cargado para este host"]];
  // La página puede terminar en otro deployment del mismo proyecto (un redirect entre alias): vale
  // si ese host también es un preview cubierto por las reglas.
  const isAllowedPreview = (pageUrl) => {
    try { return rules.some((r) => r.matches(new URL(pageUrl))); } catch { return false; }
  };
  const mcp = startMcp(command, args, { ...env, ...serverEnv });
  let contacted = [];
  try {
    await mcp.init();
    await mcp.tool("browser_resize", { width: 390, height: 844 });
    const mobile = await mcp.tool("browser_navigate", { url: target.href });
    const pageUrl = (mobile.text.match(/Page URL:\s*(\S+)/) || [])[1] || "(sin url)";
    const title = (mobile.text.match(/Page Title:\s*(.*)/) || [])[1] || "(sin título)";
    const onLogin = looksLikeVercelLogin(mobile.text) || hostOf(pageUrl) === "vercel.com";
    console.log(`mobile: ${pageUrl} — «${title.trim()}»`);
    checks.push([!mobile.isError && !onLogin && isAllowedPreview(pageUrl), "el preview abre en mobile (390px), no en el login de Vercel"]);
    const shotMobile = await mcp.tool("browser_take_screenshot", { filename: ".playwright-mcp/bypass-check-mobile.png", fullPage: true });
    if (!shotMobile.isError) console.log("screenshot: .playwright-mcp/bypass-check-mobile.png");
    const reqs = await mcp.tool("browser_network_requests", { static: true });
    const list = parseRequests(reqs.text);
    contacted = [...new Set(list.map((r) => hostOf(r.url)).filter(Boolean))];
    const doc = list.find((r) => isAllowedPreview(r.url));
    if (doc) {
      const headers = (await mcp.tool("browser_network_request", { index: doc.index, part: "request-headers" })).text;
      checks.push([!headers.toLowerCase().includes(HEADER), "el request del browser no muestra el header"]);
    }
    await mcp.tool("browser_resize", { width: 1280, height: 800 });
    const desktop = await mcp.tool("browser_navigate", { url: target.href });
    const deskUrl = (desktop.text.match(/Page URL:\s*(\S+)/) || [])[1] || "(sin url)";
    checks.push([!desktop.isError && !looksLikeVercelLogin(desktop.text) && isAllowedPreview(deskUrl), "el preview abre en desktop (1280px)"]);
    const shotDesktop = await mcp.tool("browser_take_screenshot", { filename: ".playwright-mcp/bypass-check-desktop.png", fullPage: true });
    if (!shotDesktop.isError) console.log("screenshot: .playwright-mcp/bypass-check-desktop.png");
  } finally {
    await mcp.close();
  }

  const headerHosts = headerHostsFromLog(mcp.stderr);
  console.log(`hosts con los que habló la página: ${contacted.join(", ") || "(ninguno)"}`);
  console.log(`hosts que recibieron el header: ${headerHosts.join(", ") || "(ninguno)"}`);
  const outside = headerHosts.filter((h) => !isAllowedPreview(`https://${h}`));
  checks.push([headerHosts.length > outside.length, "el bypass se usó: al menos un preview del proyecto recibió el header"]);
  checks.push([outside.length === 0, `el header no fue a ningún host fuera de los previews del proyecto${outside.length ? ` (fue a: ${outside.join(", ")})` : ""}`]);
  checks.push([!leaked(secrets, mcp), "el secreto no aparece en ninguna salida del MCP (tools + log)"]);
  for (const line of mcp.stderr.filter((l) => l.includes("[vercel-preview-bypass]") && !l.includes("header enviado"))) console.log(`log: ${line}`);
  return report(checks);
}

// ---------------------------------------------------------------- main
const [mode, ...rest] = process.argv.slice(2);
let ok = false;
try {
  if (mode === "selftest") {
    ok = await selftest();
  } else if (mode === "preview" && rest[0]) {
    const i = rest.indexOf("--mcp-config");
    const mcpConfig = i >= 0 ? rest[i + 1] : "plugins/team-growth/qa.mcp.json";
    ok = await previewCheck(rest[0], mcpConfig);
  } else {
    console.log("uso: check.mjs selftest | check.mjs preview <url> [--mcp-config <qa.mcp.json>]");
  }
} catch (error) {
  let line = String((error && error.message) || error).split("\n")[0];
  for (const secret of knownSecrets) line = line.split(secret).join("[redacted]");
  console.log(`FALLA ${line}`);
}
process.exit(ok ? 0 : 1);
