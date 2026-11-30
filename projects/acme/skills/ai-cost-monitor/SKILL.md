---
name: ai-cost-monitor
description: Use when checking the product's daily AI spend — tokens and estimated cost per day from the usage table, priced with the product's own price list and split by segment, plus the month's projected close. Runs daily; read-only. Opens an [Alert] in Linear ONLY when a day or the projected month crosses a threshold in its «Umbrales» section; otherwise it creates no issue and only leaves the mirror in queue/pending-review.
hitl_level: 1
owner: owner
agent: numa
schedule: "15 8 * * *"   # todos los días 08:15 (cron: automation/n8n/numa-ai-cost.json)
inputs:
  - "supabase (read-only) — TODO(acme): la tabla donde tu app guarda el uso de IA (aquí, llm_calls)"
  - "repo del producto (read-only) — TODO(acme): el archivo con los precios por modelo"
  - "Linear ACM: [Alert] Costo de IA abiertos (para no repetirlos)"
outputs:
  - "brief como result (run-skill.ps1 lo espeja a queue/pending-review/)"
  - "[Alert] Costo de IA (label agent-proposal), solo si se pasa un umbral"
cost_budget_usd: 1
---

<!-- EJEMPLO: skill del proyecto Acme. La tabla, los modelos, los precios y los umbrales son ficticios: reemplázalos por los tuyos. -->

# Costo de IA (Numa 📊, todos los días 08:15)

Para qué existe: **ver antes de fin de mes si va a haber costos extra.** Es una medición de uso (tokens × precio de lista), no una factura. Lo que gastan los agentes de este repo no entra: si corren contra una suscripción, ya está pagado.

Este archivo supone que tu app guarda una fila por llamada a un modelo. Si todavía no lo hace, ese es el primer paso: `created_at`, `environment`, `feature`, `provider`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`.

## Contexto (cargar primero)

Los precios viven en el **código del producto**. Lee ese archivo antes de medir: si un precio no coincide con la consulta de abajo, **manda el código**; usa el suyo y dilo en el brief.

## Ventanas

- **Ayer** = el último día completo en la zona horaria del negocio. El día de hoy no se proyecta ni se compara: está por la mitad.
- **Ritmo** = promedio diario de los últimos 7 días completos.
- **Cierre del mes** = lo acumulado del mes hasta ayer, con `fuera_de_produccion`, + ritmo × días que faltan (hoy incluido). El ritmo va **sin** `fuera_de_produccion`: un script que se corrió una vez ya se pagó, pero no se repite todos los días.

## Consulta

Trae desde 8 días antes del comienzo del mes, para tener ritmo también el día 1.

```sql
-- Reemplaza America/New_York por la zona horaria de tu negocio.
with base as (
  select e.*, (e.created_at at time zone 'America/New_York')::date as dia,
    case when e.environment is distinct from 'production' then 'fuera_de_produccion'
         when e.feature in ('batch_enrichment') then 'procesos'      -- TODO(acme): lo que corre solo
         when e.feature in ('free_preview') then 'gratis'            -- TODO(acme): lo que usa quien no pagó
         else 'pagos_y_uso' end as segmento
  from public.llm_calls e
  where e.created_at >= (date_trunc('month', now() at time zone 'America/New_York') - interval '8 days') at time zone 'America/New_York'
), precios(model, entrada, salida, cache_lectura, cache_escritura) as (values
  -- TODO(acme): USD por millón de tokens, copiados del código del producto. Estos valores son inventados.
  ('modelo-chico', 1.00, 2.00, 0.10, 0.00),
  ('modelo-grande', 5.00, 10.00, 0.50, 5.00)
)
select b.dia, b.segmento,
  count(*) as llamadas,
  round(coalesce(sum(b.input_tokens * p.entrada + b.output_tokens * p.salida
    + coalesce(b.cache_read_tokens, 0) * p.cache_lectura
    + coalesce(b.cache_write_tokens, 0) * p.cache_escritura) / 1e6, 0), 4) as usd,
  count(*) filter (where p.model is null) as llamadas_sin_precio
from base b left join precios p using (model)
group by 1, 2 order by 1, 2;
```

Para el detalle de ayer, la misma base agrupada por `feature, provider, model`, ordenada por costo. Un modelo que no está en `precios` sale con el costo vacío, no en cero.

## Cómo leerlo

- **Modelo sin precio.** No se suma al total ni se supone: lístalo con sus llamadas y sus tokens, y pide su precio en «Para el owner».
- **`fuera_de_produccion`.** Son scripts corridos a mano, desarrollo y mediciones. Se pagan igual y pueden ser una parte grande del mes: un monitor que filtra solo producción no los ve. Muéstralos siempre en su línea, con la función que más pesa.
- **Precios por horario.** Si un proveedor cobra distinto según la hora, la consulta tiene que separarlo: el promedio esconde el salto.
- **Lo que no queda registrado** (un proveedor que tu app no anota) va en una línea del brief, con nombre y sin estimarlo.
- **Segmentos.** Si la tabla no tiene usuario, la separación es por función. Dilo así; no la presentes como el costo exacto de quien pagó.

## Umbrales

| Qué | Umbral |
|---|---|
| Ayer, usuarios (`gratis` + `pagos_y_uso`) | TODO(acme): más de USD X |
| Ayer, procesos | TODO(acme): más de USD X |
| Cierre del mes proyectado | TODO(acme): más de USD X |

Un umbral que salta todos los días no avisa nada. Si el gasto subió porque se vende más, se sube el umbral y se anota por qué. `fuera_de_produccion` no entra en los del día.

## Output

1. **Brief como `result`, siempre** (lo espeja el wrapper):
```
**IA de Acme, <ayer>:** USD <x> (<n> llamadas) · usuarios USD <x> · procesos USD <x> · fuera de producción USD <x>
Mes hasta ayer: USD <x> (fuera de producción USD <x>) · ritmo 7 días: USD <x>/día · cierre proyectado: USD <x>
<Si es normal, una línea. Si no, qué función explica el salto, con su n.>

| Función | Proveedor y modelo | Llamadas | USD |   (ayer, las 5 que más pesan)
- Sin precio: <modelo, n o «ninguno»>
- No registrado: <proveedores que la app no anota>
```
2. **Sin ningún umbral pasado: no crees issue.** Un día sin novedad queda solo en el espejo.
3. **Con un umbral pasado**, un issue en ACM (`Backlog`, label `agent-proposal`, sin asignar, sin prioridad), con el brief como cuerpo y primero qué umbral se pasó y por cuánto:
   - **Un día:** `[Alert] Costo de IA: <segmento> pasó USD <umbral> el <fecha>`. Antes, busca uno **abierto** de ese mismo segmento: si existe, no abras otro; déjale un comentario de una línea con la fecha y el monto.
   - **El mes:** `[Alert] Costo de IA: <mes> proyectado en USD <x>`, **uno por mes**. Si ya existe uno de ese mes, abierto o cerrado, no abras otro; comenta solo si la proyección subió 25% o más respecto de su último dato.

## Límites

- Read-only: SQL de solo lectura por el MCP. Nada de Write.
- Solo agregados: nunca emails, ids de usuario ni el contenido de una llamada.
- **No propongas cambios de modelo.** Muestras el gasto; la decisión es del owner.
- Sin estimar ingresos ni margen.
