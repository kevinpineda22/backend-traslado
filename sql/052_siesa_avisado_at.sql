-- ---------------------------------------------------------------------------
-- 052 — Recordar si a inventarios ya se le avisó un problema de SIESA
-- ---------------------------------------------------------------------------
--
-- QUÉ RESUELVE
-- Tomás (Inventarios@) recibe los avisos de SIESA EN EL MOMENTO (error al subir,
-- envío incierto) y además el resumen de las 23:00 le volvía a listar esos mismos
-- traslados en "Traslados sin cerrar en SIESA" — y todas las noches mientras
-- siguieran abiertos. Pidió (01/12/2026): de noche, NADA que ya le llegó.
--
-- No alcanza con sacar la sección: el cron reintenta los 'pendiente' y, al agotar
-- los intentos, los pasa a 'fallido' SIN mandar correo. Para esos, el resumen es
-- el único aviso que existe.
--
-- QUÉ HACE
-- `siesa_avisado_at` se llena cuando un correo de SIESA a inventarios sale bien.
-- El resumen solo lista los abiertos con la columna en NULL. Si el resumen lo
-- llega a listar, se marca (el resumen también es un aviso), así no se repite la
-- noche siguiente.
--
-- BACKFILL
-- Todo lo que hoy está abierto ya le llegó: o por correo en el momento, o en el
-- resumen de anoche (que listaba TODOS los abiertos). Se marca con now() para que
-- esta noche no vuelva a aparecer.
--
-- ORDEN: correr ANTES del deploy. Sin la columna, el resumen falla entero y la
-- sección Traslados sale en rojo ("no se pudo obtener").
-- ---------------------------------------------------------------------------

alter table public.traslados_despachos
  add column if not exists siesa_avisado_at timestamptz;

comment on column public.traslados_despachos.siesa_avisado_at is
  'Cuándo se le avisó a inventarios de un problema de SIESA de este despacho (correo en el momento o resumen de las 23:00). NULL = nunca se le avisó: va en el próximo resumen.';

update public.traslados_despachos
   set siesa_avisado_at = now()
 where siesa_estado in ('pendiente', 'fallido', 'incierto')
   and siesa_avisado_at is null;
