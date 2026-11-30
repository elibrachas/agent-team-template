---
name: spend-monthly-report
description: Use when reporting what every product cost in the month that just closed — hosting, databases, AI spend, ads, payment fees and fixed subscriptions, read from each source that day and split by product, next to what each product collected. Names what cannot be seen instead of counting it as zero, and never adds two currencies. Leaves one [Report] Gasto in Linear on day 1 of every month; read-only.
hitl_level: 1
owner: owner
agent: numa
schedule: "0 9 1 * *"   # día 1 de cada mes, 09:00 (cron: automation/n8n/numa-spend.json)
mcp_variant: spend
extra_allowed_tools: mcp__vercel__vercel_billing
inputs:
  - "vercel (read-only) — vercel_billing, solo totales del team"
  - "supabase (read-only) — solo las consultas de esta skill"
  - "google-ads (read-only) — gasto del mes"
  - "stripe (read-only) — comisiones del mes, solo agregados"
  - "repo del producto (read-only) — precios de IA"
  - "Linear ACM: el [Report] Gasto del mes anterior"
outputs:
  - "[Report] Gasto <mes> <año> en ACM (label agent-report), uno por mes"
  - "brief como result (run-skill.ps1 lo espeja a queue/pending-review/)"
cost_budget_usd: 3
---

<!-- EJEMPLO: skill del proyecto Acme. Ningún número de este archivo es real: los costos fijos los completa el owner, con su fecha y de dónde salen. -->

# Gasto del mes (Numa 📊, día 1, 09:00)

Para qué existe: **cuánto costó cada producto el mes que cerró**, al lado de lo que cobró. Con varios productos se corre una sola vez, desde uno de ellos.

## Las tres reglas

1. **Datos reales, no estimados.** Cada número se lee ese día de su fuente. Nada de proyecciones, promedios ni el número del mes pasado. Si una fuente no responde, su fila dice **«no se pudo leer»** y no entra en el total.
2. **Cada número dice qué es**: `facturado` (lo dice el proveedor), `medido` (uso registrado × precio de lista), `fijo` (lo informó el owner, o sale de un pago único repartido en meses) o `tasa` (un porcentaje que informó el owner).
3. **Dos monedas nunca se suman.** Si no hay una fuente de tipo de cambio, van separadas: no busques una.

**Ventana:** el mes calendario que cerró, de punta a punta, en la zona horaria del negocio.

## Costos fijos (los edita el owner; con su fecha y de dónde salen)

| Qué | Por mes | De dónde sale | A quién se le carga |
|---|---|---|---|
| Base de datos | TODO(acme) | TODO(acme): plan, fecha | TODO(acme) |
| Servidor propio (VPS) | TODO(acme): si se pagó por adelantado, el total dividido por los meses, con la fecha de renovación y su precio | TODO(acme): factura, fecha | en partes iguales a los productos que corren ahí |
| Suscripción de Claude | TODO(acme) | TODO(acme) | en partes iguales entre los proyectos |
| GitHub, email, otros | TODO(acme) | TODO(acme) | TODO(acme) |
| Pasarela sin API de lectura | TODO(acme): % de lo cobrado | TODO(acme) | TODO(acme) |

El `cost_usd` de `audit/` es nominal cuando los agentes corren contra una suscripción: no lo sumes, ya está en esa fila.

## Paso 1 — Hosting (`facturado`)

`vercel_billing` del día 1 al último del mes. Mira `complete`: si es `false`, repite los días que faltan; si sigue, di cuántos faltan y que el total es un piso. Si el plan es una cuota fija con uso incluido, el costo es el mayor entre la cuota y lo que dice Vercel menos lo incluido. Es de todo el team: si lo usan varios productos, va en la fila «Compartido».

## Paso 2 — IA (`medido`)

Lee los precios en el código del producto y usa la consulta de `ai-cost-monitor`, con la ventana del mes que cerró y **todas** las llamadas, también las que no salieron de producción: se pagan igual. Informa aparte el total de `fuera_de_produccion` y las dos funciones que más pesan. Un modelo sin precio se lista con sus llamadas y **no se suma**.

Si la base guarda el **último** costo de un registro y no uno por llamada, lo que sale es un techo o un piso, no el gasto: dilo en la fila.

## Paso 3 — Anuncios (`facturado`)

Google Ads: `metrics.cost_micros`, `metrics.clicks` y `metrics.conversions` de `customer`, con `segments.date` del mes. Plata = `cost_micros / 1000000`, en la moneda de la cuenta. Muéstralo al lado del mes anterior, pedido con la misma consulta.

## Paso 4 — Lo cobrado y las comisiones

- **Lo cobrado** (`medido`): TODO(acme): la consulta de compras pagadas del mes, por moneda, con las reglas de revenue de `data-model.md`. Puede dar de menos si las compras se borran con la cuenta del usuario: crúzala con la pasarela y usa la que traiga más cobros, diciéndolo.
- **Comisiones de Stripe** (`facturado`): las balance transactions del mes (`fee` en centavos), sumadas por tipo. Si la cuenta la comparten varios productos, separa por tipo de cobro y deja lo que no se puede atribuir en «Compartido».
- **Cuentas de prueba del owner:** su cobro no es ingreso; su comisión sí es costo. TODO(acme): cuáles son, por un criterio que no sea el email.
- Si una fuente no se lee en esta corrida, en esa celda va «no se ve», nunca 0.

## Lo que no se ve

Va siempre, con nombre: TODO(acme) (p. ej. la factura de un proveedor sin API, una VM en otra cuenta de facturación, los dominios). Si la factura de un proveedor y lo medido no coinciden, la diferencia no está en el total: dilo.

## Output

1. **Brief como `result`** (lo espeja el wrapper): el mismo texto del issue.
2. **`[Report] Gasto <mes> <año>`** en ACM (`Backlog`, label `agent-report`, sin asignar, sin prioridad):
```
**<Mes>:** <moneda 1> <x> + <moneda 2> <x> · el mes anterior: <x> + <x>
<2-3 líneas: qué cambió y por qué, con el número. Si una fuente no se pudo leer, se dice aquí primero.>

### Por producto
| Producto | IA | Servidores | Suscripciones | Anuncios y comisiones | Total | Cobró |

### Por proveedor
| Proveedor | Este mes | Mes anterior | Qué es |   (facturado, medido, fijo o tasa)

### IA: las cinco funciones que más pesaron
| Función | Modelo | Llamadas | USD | Origen |

### No se ve
- <una línea por cada una>

### Para el owner
- <Máximo 3, y solo si hay algo que decidir: un costo fijo que cambió, un modelo sin precio, una fuente caída.>

Fuentes: Vercel ✅ · Base ✅ · Google Ads ✅ · Stripe ✅
```

Las sumas de «Por producto» y «Por proveedor» tienen que dar lo mismo en cada moneda: revísalo antes de publicar. Para comparar, busca el `[Report] Gasto` del mes anterior; si no existe, dilo y deja la columna vacía.

## Límites

- Read-only: SQL de solo lectura por el MCP. Nada de Write.
- **Con las bases de otros productos, solo las consultas de esta skill.**
- De Stripe y de Google Ads, solo agregados: nunca emails, nombres ni últimos 4 dígitos.
- No propongas cambios de plan, de modelo ni de presupuesto de anuncios: muestras el gasto; la decisión es del owner.
