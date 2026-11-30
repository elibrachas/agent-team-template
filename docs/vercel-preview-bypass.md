# Previews de Vercel para Qualy (Protection Bypass for Automation)

Opcional: solo si los previews de tu producto están detrás de **Vercel Authentication**. Sin esto, cada preview redirige a `vercel.com/sso-api`, Qualy solo puede leer el código, y un problema de CSS que rompe la pantalla puede pasar como PASS. Con esto, el Playwright de Qualy abre el preview desde el server, antes del merge.

Es aparte del MCP read-only de Vercel ([`vercel-readonly-source.md`](vercel-readonly-source.md)): aquel usa el token de la API para leer deploys y logs; esto usa un **secreto de bypass por proyecto**, que solo sirve para **ver** deployments de ese proyecto y no da acceso a la API, a las env vars ni a otros proyectos.

Si el producto no tiene previews, no necesitas nada de esto: ver [`deploy-sin-previews.md`](deploy-sin-previews.md).

## Cómo funciona

1. `project.json → vercel` declara `teamSlug` y, en cada proyecto, `previewBypassVar`: el **nombre** de la variable que tiene el secreto. Son nombres, no secretos.
2. `scripts/project.ps1 → Set-ProjectPreviewBypassEnv` arma `PLAYWRIGHT_VERCEL_BYPASS_RULES` con esos nombres y **borra del entorno de la corrida cualquier `VERCEL_PREVIEW_BYPASS_*` que ese proyecto no declare**. Así el secreto de un producto que quedó en `.env.server` nunca llega al browser de una corrida de otro.
3. `qa.mcp.json` levanta una versión **fijada** de `@playwright/mcp` con `--init-page scripts/playwright-vercel-bypass/init-page.cjs`.
4. El init page registra una ruta en el contexto del browser que intercepta **solo** los hosts de deployment de esos proyectos:
   - `https://<proyecto>-<9 alfanuméricos>-<team>.vercel.app` (cada deployment)
   - `https://<proyecto>-git-<rama>[-<hash>]-<team>.vercel.app` (la URL de la rama)

   Para esos requests hace la llamada desde Node (`route.fetch`) con `x-vercel-protection-bypass` y le devuelve la respuesta al browser (`route.fulfill`). El resto (analytics, fuentes, tu dominio propio) ni pasa por la ruta.
5. Lee el secreto una vez y lo saca del `process.env` del servidor MCP.

Qualy no hace nada especial: abre la URL tal cual. Si el secreto falta o está mal, termina en el login de Vercel, y su prompt le pide decirlo textual («No pude abrir el preview: …») y no dar nunca un PASS visual sin haber visto el render.

## Modelo de seguridad

**Adónde va el secreto.** Solo a los hosts de arriba, por HTTPS, sin otro puerto. No matchea tu dominio propio, ni el alias de producción, ni otros proyectos del team (`init-page.test.mjs` lo cubre).

**Redirects.** No se siguen en Node (`maxRedirects: 0`). Un 3xx a otro host vuelve tal cual al browser, que lo sigue sin header. Un 3xx de **navegación** a otro deployment del mismo proyecto se cambia por una página mínima que hace `location.replace(destino)`, con el header `x-preview-bypass-redirect: <status> <destino>` para que se vea el redirect original.

**Lo que ve el agente.** Nada del secreto: no va en la URL, no hay cookie de bypass, los headers que muestra el browser son los suyos y los errores se recortan a la primera línea con el secreto tapado.

**Lo que se descartó y por qué:**

| Alternativa | Problema |
|---|---|
| `contextOptions.extraHTTPHeaders` | Manda el header a **todos** los hosts: analytics, fuentes, terceros. |
| `route.continue({ headers })` | El header viaja con todo el redirect: un 302 del preview a un tercero le lleva el secreto. |
| `--allowed-origins` / `--blocked-origins` | No son una frontera de seguridad y no afectan redirects. Además no agregan headers. |
| Query `?x-vercel-protection-bypass=` | El secreto queda en la URL: lo ve el agente, va al historial, a logs y a `Referer`. |
| `x-vercel-set-bypass-cookie` | Deja una credencial en el browser. |

**Riesgo residual.**
- Qualy corre con `Bash`, `Read` y `browser_run_code_unsafe`: técnicamente puede leer el secreto de su entorno o del `.env`, igual que el resto de las credenciales del server. Su prompt se lo prohíbe y el init page lo saca del `process.env` del MCP. Si aparece en un comentario, un log o un prompt, rótalo.
- El secreto deja **ver** cualquier deployment del proyecto. Si tus previews corren contra la base de producción, las reglas de Qualy no cambian: no se registra ni inicia sesión, y llega hasta el borde de una mutación sin ejecutarla.

**Si tu app ya usa el bypass** (por ejemplo, para que un tercero llame a un webhook de un preview con `VERCEL_AUTOMATION_BYPASS_SECRET`), el de Qualy tiene que ser **otro secreto**: el de la variable de sistema lo ve el código de cada deployment y, en ese caso, también el tercero. Vercel deja tener varios por proyecto.

## Alta (una vez por proyecto)

Los secretos los creas y guardas tú: ningún agente los genera ni los lee.

1. **El browser de la versión fijada**, con el usuario real del server (no SYSTEM) y **antes** de que el cambio llegue a la copia viva: `npx -y @playwright/mcp@0.0.83 install-browser chromium`. Sin esto, el Playwright de Qualy y el de Daly no levantan.
2. **Selftest**, sin secretos ni red: `powershell -ExecutionPolicy Bypass -File scripts\check-preview-bypass.ps1 -SelfTest`.
3. **El secreto en Vercel**: *Project → Settings → Deployment Protection → Protection Bypass for Automation*, o `vercel project protection enable <proyecto> --scope <team> --protection-bypass` en tu terminal. Cópialo directo a tu gestor de secretos, sin pegarlo en un chat ni en un issue.
4. **`project.json → vercel`**: `teamSlug` y `previewBypassVar` (p. ej. `VERCEL_PREVIEW_BYPASS_ACME_APP`).
5. **`qa.mcp.json`**: la variable del secreto en el `env` del server `playwright`.
6. **`.env.<slug>` del server**: `VERCEL_PREVIEW_BYPASS_ACME_APP=<valor>`.
7. **Que lo toma**, sin llamar a claude: `scripts\run-qualy.ps1 -Job log-review -Project <slug> -DryRun`. La línea `Vercel :` termina en `previews: <proyecto>=secreto cargado`.
8. **Contra un preview real**: `scripts\check-preview-bypass.ps1 -Project <slug> -Url <preview>`. Lo abre en 390px y 1280px y lista con qué hosts habló la página y cuáles recibieron el header. Sale con 1 si no abrió, si el header fue a otro host o si el secreto apareció en alguna salida.

## Rotar o revocar

Cuándo: si apareció en un log, un comentario, un prompt o un chat; si alguien con acceso al server deja de tenerlo; y una vez al año. Crea el nuevo **antes** de borrar el viejo, actualiza el gestor de secretos y el `.env` del server, corre el chequeo y recién ahí revoca el viejo en Vercel.

## Subir la versión de Playwright MCP

La versión está fijada en `qa.mcp.json` y `design.mcp.json`. Para subirla: cámbiala en todos a la vez, instala el browser como el usuario real antes de que el cambio llegue a la copia viva y corre el `-SelfTest`. Si el init page dejó de cargarse, el selftest falla en el primer paso.
