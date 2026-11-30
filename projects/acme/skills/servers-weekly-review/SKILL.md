---
name: servers-weekly-review
description: Use when reviewing what the servers cost every week — Vercel team billing by day and service with the month's projected close, and database and file size of every Supabase project against its plan. Says plainly what cannot be seen from here. Leaves a [Report] Servidores in Linear every week and an [Alert] only when a threshold is crossed. Runs Mondays; read-only.
hitl_level: 1
owner: owner
agent: numa
schedule: "0 10 * * 1"   # lunes 10:00 (cron: automation/n8n/numa-servers.json)
mcp_variant: servers
extra_allowed_tools: mcp__vercel__vercel_billing
inputs:
  - "vercel (read-only) — vercel_billing, solo totales del team"
  - "supabase de cada proyecto (read-only) — solo tamaños, ver «Límites»"
  - "Linear ACM: el [Report] Servidores anterior y los [Alert] abiertos"
outputs:
  - "[Report] Servidores YYYY-MM-DD en ACM (label agent-report), uno por semana"
  - "[Alert] Servidores (label agent-proposal), solo si se pasa un umbral"
  - "brief como result (run-skill.ps1 lo espeja a queue/pending-review/)"
cost_budget_usd: 2
---

<!-- EJEMPLO: skill del proyecto Acme. Planes, precios y umbrales son TODO: complétalos con lo que pagas tú. -->

# Servidores (Numa 📊, lunes 10:00)

Para qué existe: **ver cada semana el uso de los servicios que se pagan y si el mes va a cerrar arriba del plan.** Con varios productos se corre **una sola vez**, desde uno de ellos, porque la facturación del hosting es de toda la cuenta.

## Lo que informó el owner (con fecha)

| Qué | Dato | Fecha y fuente |
|---|---|---|
| Base de datos | TODO(acme): plan y precio por base | TODO(acme) |
| Vercel | TODO(acme): cuota fija del plan y cuánto uso incluye | TODO(acme) |
| Límites del plan | TODO(acme): disco por base, archivos | TODO(acme): documentación del proveedor, fecha de lectura |

Un dato sin fecha no sirve: los planes cambian. Si uno cambia, se edita aquí.

## Paso 1 — Vercel

Tres llamadas a `vercel_billing` (hasta 31 días por llamada):
1. **Mes en curso**: `since` = día 1, `until` = ayer. El día 1 no hay nada todavía: dilo.
2. **Últimos 21 días**: para el ritmo y los picos, aunque crucen el mes.
3. **Mes anterior completo**: la base de comparación.

Mira siempre `complete`. Si es `false`, repite los días de `coverage.failedDays` y `coverage.missingDays`; si sigue, los totales son un piso y hay que decirlo. Ignora los días con `open: true`: no terminaron.

Usa `effectiveUsd`, no `billedUsd`: trae el plan prorrateado todos los días, y `billedUsd` lo trae en cero algunos.

- **Ritmo** = promedio de `effectiveUsd` de los últimos 7 días cerrados.
- **Cierre del mes** = acumulado de días cerrados + ritmo × días que faltan.
- **Costo del mes** = si tu plan es una cuota fija que incluye uso, el costo es el cierre menos lo incluido y **nunca menos que la cuota**: lo que no se usa se pierde.
- **Base del pico** = promedio de los 14 días cerrados anteriores al día que miras.

Es del team entero: no se puede repartir por producto desde esta fuente.

**Si un producto se mudó de hosting**, una baja del gasto desde esa fecha es la mudanza, no un ahorro ni un error de la fuente. Anota la fecha aquí y dilo cuando compares meses.

## Paso 2 — Bases de datos

La misma consulta en cada base:

```sql
select pg_database_size(current_database()) as base_bytes,
  (select coalesce(sum((metadata->>'size')::bigint), 0) from storage.objects) as archivos_bytes,
  (select count(*) from storage.objects) as archivos;
```

| Server (tool `mcp__<server>__execute_sql`) | Base |
|---|---|
| `supabase` | Acme |
| TODO(acme): `supabase-<otro>` | otra base (agrégala en `servers.mcp.json` y en `extra_allowed_tools`) |

`pg_database_size` no es exactamente el disco que se cobra: tómalo como referencia. Si una base no responde, dilo en su fila y no la cuentes como cero. Compara con el `[Report] Servidores` anterior y saca el crecimiento por semana; si es positivo, di en cuántas semanas llega al límite a ese ritmo.

## Lo que no se ve desde aquí

Dilo siempre, en una línea, con nombre y sin estimarlo: TODO(acme) (p. ej. egress y usuarios activos de la base, el proveedor de email, un VPS o una VM sin conexión).

## Umbrales

| Qué | Umbral |
|---|---|
| Vercel, costo del mes proyectado | 1,5 veces o más el del mes anterior **y** una diferencia mínima (TODO(acme)). Así, dos meses dentro de la cuota no avisan |
| Vercel, un día cerrado de la última semana | 3 veces o más su base del pico, con al menos 14 días de base |
| Una base, o los archivos | 80% o más del límite del plan |

## Output

1. **Brief como `result`** (lo espeja el wrapper): el mismo texto del issue.
2. **`[Report] Servidores YYYY-MM-DD`** en ACM, cada semana (`Backlog`, label `agent-report`, sin asignar, sin prioridad):
```
**Este mes, estimado:** USD <x> (Vercel USD <x> + bases USD <x>) · el mes pasado Vercel cerró en USD <x>
**Vercel:** va USD <x> · ritmo USD <x>/día · cierre USD <x>
**Bases:** <n>, <x> GB en total · la más cerca de su límite: <base, %>
<2-3 líneas: qué cambió y si el mes viene arriba del anterior.>

### Vercel
| Día | Costo | Lo que más pesó |   (últimos 7 días cerrados)
| Servicio | Costo del mes | Cantidad |   (los 6 que más pesan)

### Bases
| Base | Tamaño | % del límite | Archivos | Cambio en la semana |

### No se ve desde aquí
### Para el owner
- <Máximo 3, y solo si hay algo que decidir o mirar.>

Fuentes: Vercel ✅ · Bases <n>/<n> ✅
```
3. **`[Alert] Servidores: <qué pasó>`** (label `agent-proposal`), solo con un umbral pasado y con el dato y el servicio que lo explica. Antes, busca uno **abierto** con la misma causa: si existe, no abras otro; déjale un comentario de una línea.

## Límites

- Read-only: SQL de solo lectura por el MCP, y `vercel_billing` por el suyo. Nada de Write.
- **Con las bases de otros productos, solo la consulta del Paso 2.** Es la única razón por la que esta corrida las ve: no listes tablas ni leas filas. `storage.objects` se suma: nunca nombres de archivo.
- No propongas cambios de plan ni de arquitectura, ni cerrar una base: muestras el uso; la decisión es del owner.
