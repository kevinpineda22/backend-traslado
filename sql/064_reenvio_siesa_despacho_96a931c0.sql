-- ---------------------------------------------------------------------------
-- 064 — Reset para reenviar a SIESA el despacho 96a931c0 con fecha 2026-12-14
-- ---------------------------------------------------------------------------
--
-- REQUIERE la 063 aplicada primero (columna siesa_fecha_documento).
-- Se aplica ENTERO, UNA vez, en el SQL Editor de Supabase. Es idempotente y con
-- guarda: si ya se corrió, avisa y no hace nada.
--
-- CONTEXTO
-- Los documentos SIESA de este despacho (salida 1906, entrada 1572 y el ajuste)
-- fueron ANULADOS en SIESA por el negocio (la consulta de transito filtra f350_ind_estado <> 2). Los renglones de los 4 arroces ya
-- se corrigieron con la 062. Este script deja el despacho listo para enviarse de
-- nuevo, fechado 2026-12-14.
--
-- QUÉ HACE
-- Devuelve los campos siesa_* a 'pendiente' / NULL, fija siesa_fecha_documento =
-- '2026-12-14' y anota el reset en siesa_intentos_log. NO toca el `estado` del
-- despacho ni los ítems.
--
-- DESPUÉS DE CORRERLO
-- El cron (*/10) puede enviarlo automáticamente; es lo esperado.
--
-- GUARDA
-- Solo actúa si siesa_estado='enviado', siesa_salida_docto='1906',
-- siesa_docto='1572' y siesa_entrada_ajuste_estado IS NULL. Debe afectar
-- exactamente 1 fila; si no, aborta. Si ya está reseteado, solo avisa.

DO $$
DECLARE
  v_id    constant uuid := '96a931c0-9361-4996-9195-1cf712a875c7';
  v_filas integer;
BEGIN
  UPDATE traslados_despachos
     SET siesa_estado            = 'pendiente',
         siesa_intentos          = 0,
         siesa_error             = NULL,
         siesa_enviado_at        = NULL,
         siesa_docto             = NULL,
         siesa_payload           = NULL,
         siesa_salida_docto      = NULL,
         siesa_salida_at         = NULL,
         siesa_salida_payload    = NULL,
         siesa_salida_respuesta  = NULL,
         siesa_entrada_externa   = false,
         siesa_avisado_at        = NULL,
         siesa_ajuste_estado     = NULL,
         siesa_ajuste_docto      = NULL,
         siesa_ajuste_at         = NULL,
         siesa_ajuste_error      = NULL,
         siesa_ajuste_payload    = NULL,
         siesa_fecha_documento   = DATE '2026-12-14',
         siesa_intentos_log      = COALESCE(siesa_intentos_log, '[]'::jsonb) ||
           jsonb_build_array(jsonb_build_object(
             'at',     now(),
             'fase',   'reset-manual',
             'estado', 'pendiente',
             'error',  'Reset manual: docs 1906/1572/ajuste anulados en SIESA; reenvio con fecha 2026-12-14'
           ))
   WHERE id = v_id
     AND siesa_estado = 'enviado'
     AND siesa_salida_docto = '1906'
     AND siesa_docto = '1572'
     AND siesa_entrada_ajuste_estado IS NULL;

  GET DIAGNOSTICS v_filas = ROW_COUNT;

  IF v_filas = 1 THEN
    RAISE NOTICE '064: despacho % reseteado para reenvio a SIESA (fecha 2026-12-14).', v_id;
  ELSIF v_filas = 0 THEN
    IF EXISTS (
      SELECT 1 FROM traslados_despachos
       WHERE id = v_id
         AND siesa_estado = 'pendiente'
         AND siesa_salida_docto IS NULL
         AND siesa_fecha_documento = DATE '2026-12-14'
    ) THEN
      RAISE NOTICE '064: el despacho % ya estaba reseteado; no se hace nada.', v_id;
    ELSE
      RAISE EXCEPTION '064: el despacho % no cumple la guarda (estado/doctos inesperados); no se modifica nada.', v_id;
    END IF;
  ELSE
    RAISE EXCEPTION '064: se esperaba afectar 1 fila y fueron %; se revierte.', v_filas;
  END IF;
END
$$;
