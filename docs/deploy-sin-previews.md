# Productos sin previews (VPS, deploy a mano)

El flujo por defecto del template supone un hosting que arma **un preview por PR** (Vercel o parecido): Qualy mira el preview, tú mergeas y el merge despliega. Este documento es la variante para un producto que corre en **un servidor propio** (un VPS con Coolify, Dokku, Docker a mano…), donde:

- no hay preview de cada PR;
- **mergear no despliega**: el deploy se dispara aparte;
- los crons son tareas programadas del servidor, no del hosting;
- los logs de runtime no los ve el MCP de Vercel.

Es por proyecto: un mismo equipo de agentes puede tener un producto en Vercel y otro en un VPS. Lo que cambia se declara en los overrides del proyecto, no en el core.

## El camino de un PR

1. **PR + revisor automático + chequeo de CI.** Un workflow de GitHub Actions corre lint y tests (y typecheck, si está limpio) **una vez**, cuando el PR está listo, y se puede volver a correr con `workflow_dispatch` sobre el último commit. No necesita secretos. Si el build lee la base de producción, no lo corras en CI: lo hace el servidor al desplegar.
2. **Antes de pasarle el PR al owner**, el lead corre el chequeo sobre el último commit y espera el verde:
   `gh workflow run ci.yml --repo <owner/repo> --ref <rama>`
3. **El owner mergea.**
4. **El deploy se dispara aparte**, solo para tareas que el owner aprobó. Después se verifica **en el sitio vivo** que el build es el nuevo (por ejemplo, el `last-modified` de un archivo estático del build). Un cambio no está publicado hasta que se ve ahí.
5. **La revisión visual va después del deploy**, en el sitio vivo y sin acciones destructivas: Qualy, y Daly contra su mockup si el cambio toca UI.
6. **Si algo se rompió, primero se vuelve a la versión anterior** y después se arregla en el mismo issue.

Si el build del servidor falla, sigue corriendo la versión anterior: se dice y el PR vuelve a Cody. Para que una versión que arranca rota no reemplace a la que anda, configura un **chequeo de salud** liviano (un archivo estático, no una página que consulta la base). Confirma que la imagen trae lo que el chequeo usa (`curl`, `wget`).

## Qué se declara en los overrides

**Cody** (`projects/<slug>/agent-overrides/cody.md`):
- En Linear dice «mergeable» o «mergeado, pendiente de deploy», nunca «en producción», hasta verlo en vivo.
- Nunca cita un check o un preview del hosting anterior como prueba.
- Si el PR toca UI, en el body dice que la revisión visual es después del deploy.
- Un cron nuevo necesita su tarea en el servidor, con el OK del owner. **Nunca en los dos lados a la vez**: correría doble.
- Una variable que se lee durante el build va también en los secretos de build.

**Qualy** (`agent-overrides/qualy.md`):
- Antes del merge: lee el diff y corre la suite unitaria. «No hay preview» no es una falla, es el modelo.
- Después del deploy: smoke y revisión visual en el sitio vivo, en mobile y desktop, con la hora del build.
- **Fuente de logs**: si los del servidor no tienen un acceso de solo lectura, lo dice en cada review. Un resumen vacío del hosting anterior **no** quiere decir que producción estuvo limpia: ese proyecto ya no recibe el tráfico.

**Numa / Greta**:
- Una baja del gasto del hosting anterior desde la fecha de la mudanza es la mudanza, no un ahorro.
- La analítica que dependía del hosting (analytics y métricas de velocidad propias) deja de recibir datos: no sirve para nada posterior.
- Si el contenido vivo se lee por HTTP, declara los dominios en `project.json → liveDomains`: los crons de SEO y AEO reciben un `WebFetch` acotado a esos hosts y a ninguno más.

**El lead** (`.claude/skills/project-lead/references/follow.md`): despliega lo aprobado, verifica en vivo y avisa si hubo que volver atrás.

## Al mudar un producto

Una mudanza deja vieja media base de conocimiento de una vez. La lista corta:

- [ ] Overrides de Cody, Qualy, Numa y Greta: dónde corre producción, desde qué fecha y qué ya no vale.
- [ ] `memory/CLAUDE.md` y `project.json → productStack`.
- [ ] `data-model.md`: los crons, con su dueño nuevo. Compara la lista real contra la del hosting anterior.
- [ ] Si el hosting anterior se apaga: deja de ser fuente de previews, builds y logs. El MCP solo devuelve historia.
- [ ] Skills que leían una base o una API que se movió: confirma que no quedaron leyendo una **copia congelada** (responde bien y siempre lo mismo, así que nadie se entera).
- [ ] Los reportes de costo: la fecha de la mudanza y el costo nuevo.
- [ ] `docs/vercel-preview-bypass.md`: si no hay previews, el bypass queda sin uso. Revocar el secreto es decisión del owner.
