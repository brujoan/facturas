# Facturas

Gestor privado de facturación creado con Next.js.

## Funciones

- Acceso protegido por contraseña y sesión HTTP-only con expiración.
- Clientes, actividades, conceptos, facturas normales y mensuales/recapitulativas.
- IVA e IRPF distintos por línea.
- Estados Borrador, Emitida, Cobrada y Anulada.
- Numeración de facturas emitidas reservada en servidor.
- Datos fiscales congelados dentro de cada factura emitida.
- Observaciones internas, PDF mediante impresión y copias JSON.
- Panel de trimestrales y gastos.
- Sincronización Mac/iPhone con Supabase, copia local y snapshots de historial.
- Laboratorio Trading IA: simulación spot con cotizaciones públicas de Kraken, aprendizaje automático, backtest cronológico y exportación CSV.
- Resolución de conflictos por `updatedAt`, tombstones de borrado y revisión atómica del estado.

## Seguridad de datos

La fuente remota de producción es Supabase. El navegador conserva una copia local como respaldo operativo.

La sincronización usa:

1. rutas privadas de Next.js protegidas por sesión;
2. firma ECDSA servidor-servidor hacia una Edge Function;
3. compare-and-swap mediante `app_state.revision`;
4. snapshot previo en `app_state_history`;
5. tombstones para que un dispositivo antiguo no resucite registros eliminados.

Los Preview deployments de Vercel **no tienen acceso al Supabase de producción**.

## Desarrollo

1. Instala Node.js 22.
2. Ejecuta `npm install`.
3. Copia `.env.example` a `.env.local`.
4. Configura `APP_PASSWORD` y `COOKIE_SECRET`.
5. Para sincronización remota, despliega `supabase/functions/facturas-sync/index.ts`, aplica `supabase/schema.sql` y configura `SUPABASE_SYNC_URL` y `SYNC_SIGNING_PRIVATE_KEY` solo en el servidor.
6. Ejecuta `npm run test:stability`.
7. Ejecuta `npm run dev`.

## Flujo de despliegue

- Los cambios se desarrollan en rama y se validan en Preview.
- Preview no escribe en la base real.
- GitHub Actions ejecuta los checks de estabilidad y `next build`.
- Solo el commit final se integra en `main`, generando un único deployment de producción.

## Nota fiscal

La aplicación es una herramienta de control. Los cálculos dependen de los datos introducidos y no sustituyen la autoliquidación ni el criterio de la AEAT/asesoría.

## Laboratorio Trading IA (experimental)

- Disponible en el menú lateral, separado de Facturas y Cuentas; no modifica Supabase ni utiliza credenciales de un bróker. La API de mercado exige la sesión de Facturas y acepta solo los tres pares permitidos.
- Capital inicial virtual de 100 €, editable; una sola posición spot, tarifas y deslizamiento configurables, cierre temporal, stop/take profit netos y bloqueo por pérdida máxima sobre el capital inicial.
- La regresión logística se ajusta a retornos, volatilidad, momentum, volumen y rango de velas de un minuto completas. Se descartan modelos sin muestras de ambas clases. La probabilidad es una estimación no calibrada.
- El backtest separa el último tramo de la muestra y reentrena cada 60 velas, incluyendo solo etiquetas ya observadas. Kraken OHLC ofrece un historial reciente limitado (unas 12 horas); no equivale a validación de una estrategia.
- La cuenta y el historial de simulación se guardan **solo en el navegador**. La automatización consulta cada 15 s mientras la pestaña esté visible; se detiene al cerrar/recargar. No se simulan transacciones durante huecos de conexión ni se ejecutan órdenes reales. No es un servicio 24/7.
- Documentación de mercado: https://docs.kraken.com/api-reference/market-data/get-ohlc-data y https://docs.kraken.com/api-reference/market-data/get-ticker-information .
- Pruebas deterministas del motor: `node --experimental-strip-types scripts/trading-check.mjs`.
