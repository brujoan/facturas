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

## Laboratorio Trading IA (experimental, 24/7)

- Disponible en el menú lateral, separado de Facturas y Cuentas; no modifica Supabase ni utiliza credenciales de un bróker. La API de mercado y las acciones sobre el estado exigen la sesión de Facturas y aceptan solo los tres pares permitidos.
- Capital inicial virtual de 100 €, editable; una sola posición spot, tarifas y deslizamiento configurables, cierre temporal, stop/take profit netos y bloqueo por pérdida máxima sobre el capital inicial.
- La regresión logística se ajusta a retornos, volatilidad, momentum, volumen y rango de velas de un minuto completas. Se descartan modelos sin muestras de ambas clases. La probabilidad es una estimación no calibrada.
- El backtest separa el último tramo de la muestra y reentrena cada 60 velas, incluyendo solo etiquetas ya observadas. Kraken OHLC ofrece un historial reciente limitado (unas 12 horas); no equivale a validación de una estrategia.
- La cuenta, el estado del bot, las operaciones y los latidos se guardan en la tabla independiente `trading_paper_session`. Supabase Cron invoca la Edge Function `facturas-trading` cada 15 s mientras esté activo: no depende de la pestaña, del dispositivo ni de Vercel para operar. No se simulan transacciones durante huecos de conexión y nunca se ejecutan órdenes reales.
- La interfaz solo muestra el estado remoto y envía acciones autenticadas por la sesión de Facturas. La Edge Function exige una firma ECDSA de alcance exclusivo para las acciones de la web; los ticks de cron usan una firma HMAC de corta duración (la clave del servidor no viaja en las cabeceras). Las tablas tienen RLS sin acceso público; las escrituras usan compare-and-swap por revisión y las acciones incluyen el ID de generación del experimento.
- Puesta en marcha: aplicar `supabase/trading-24h.sql`, desplegar la función (JWT de puerta desactivado; autenticación interna obligatoria) con los archivos `index.ts` y `engine.ts`, aplicar `supabase/trading-cron.sql`. El proceso se inicia/pausa desde la web de producción; el job no invoca la función cuando está pausado. El histórico local de v0.20.0 se conserva y se puede descargar desde Configuración, sin mezclarlo con la nueva cuenta virtual remota.
- Las pruebas de CI verifican que el motor desplegado en Supabase es idéntico al motor del backtest. El cron no implica garantía de disponibilidad continua: depende de Supabase, la conexión y Kraken.
- Documentación de mercado: https://docs.kraken.com/api-reference/market-data/get-ohlc-data y https://docs.kraken.com/api-reference/market-data/get-ticker-information .
- Pruebas deterministas del motor: `node --experimental-strip-types scripts/trading-check.mjs`.

### Trading 0.22 — mercado multi-activo
Laboratorio virtual: descubre pares spot EUR online elegibles en España cada 10 min (volumen diario estimado >= 100.000 €, spread y mínimos de orden), analiza hasta 8 (configurable) cada minuto y consulta cotizaciones cada 15 s. Estima retornos con 40 vecinos históricos; ordena por retorno neto esperado. Cuenta principal: retorno neto positivo y umbral; exploración: mejor retorno bruto previsto, incluso con retorno neto negativo; referencia: compra y mantiene el activo más líquido de la lista inicial. Las tres cuentas son independientes, no dinero real. El objetivo diario es solo una métrica. No se ha validado rentabilidad del escáner con backtesting multi-activo. Aplicar `supabase/trading-market-lab.sql` antes de desplegar la función actualizada.

### Trading 0.23 — rotación virtual continua
Añade un cuarto ledger virtual sin reiniciar las tres pruebas existentes. En cada análisis fresco, prueba la mejor subida bruta con una posición pequeña (5 % del saldo, limitada a 5–10 € y al importe configurado; solo si el mínimo del mercado lo permite). Mantiene costes completos y la duración configurada. La cuenta pausa nuevas operaciones al alcanzar el umbral diario de pérdida configurado y reanuda al cambiar el día en Madrid desde el patrimonio observado, sin reponer el saldo; límite acumulado de 50 % del capital inicial. El panel prioriza la rotación y muestra el gráfico 15 min/1 h/6 h/24 h, posición, P/L, comisiones e historial. Continúa siendo exclusivamente simulación.

### Trading 0.24 — radar de mercado y observación de patrones
Todos los mercados EUR spot líquidos y asequibles del universo se cotizan cada minuto (catálogo cada 10 min), con filtro de diferencial vigente. El radar utiliza retornos observados de 1/5/15 min y rango de 5 min, sin plaza reservada a ningún par. La mitad de cada lote de velas se asigna a la prioridad instantánea y la otra a los pares menos consultados. La estrategia predictiva mantiene su regla de rendimiento neto positivo. La rotación virtual compara el rendimiento neto de candidatos con subida bruta positiva, ajusta el importe hasta 10 € si lo requiere el mínimo del par y evita repetir durante 15 min un par que acaba de perder. Se registran observaciones hipotéticas tras el horizonte de previsión usando cotizaciones realmente recibidas, sin inventar precios ni confundirlas con operaciones. Sin reiniciar saldos ni modificar anteriores operaciones.
