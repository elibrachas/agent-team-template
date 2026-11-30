'use strict';
// Init page SOLO para `check.mjs selftest`: la misma ruta de init-page.cjs, pero con una regla contra
// el server local del test (http://127.0.0.1:<puerto>) en vez de los hosts de Vercel. No va en
// ningún .mcp.json.
const { installBypass } = require('./init-page.cjs');

module.exports.default = async ({ page }) => {
  const origin = process.env.BYPASS_SELFTEST_ORIGIN;
  const secret = process.env.BYPASS_SELFTEST_SECRET;
  if (!origin || !secret) throw new Error('faltan BYPASS_SELFTEST_ORIGIN / BYPASS_SELFTEST_SECRET');
  await installBypass(page.context(), [
    { name: 'selftest', secretVar: 'BYPASS_SELFTEST_SECRET', secret, matches: (url) => url.origin === origin },
  ]);
};
