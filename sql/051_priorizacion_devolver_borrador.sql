DO $$
BEGIN
  IF to_regprocedure('public.traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION '051 requiere la 047 (traslados_item_sin_tocar no existe)';
  END IF;
  -- El ON CONFLICT (origen, destino) WHERE estado = 'Borrador' de la función necesita este índice
  -- único parcial (013); sin él fallaría en runtime con 42P10.
  IF to_regclass('public.idx_despachos_borrador_unico') IS NULL THEN
    RAISE EXCEPTION '051 requiere la 013 (idx_despachos_borrador_unico no existe)';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 051 — Priorización de Llano: devolver al Borrador de la ruta, atómico (cerrarGrupo)
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  INDEPENDIENTE de la 049 y de la 050: se puede aplicar en cualquier       ║
-- ║  momento (solo necesita la 047, que ya está). Se aplica ENTERA, una vez,  ║
-- ║  en el SQL Editor de Supabase; después se corre                           ║
-- ║  sql/tests/051_devolver_borrador_checks.sql (debe terminar en "TODOS OK").║
-- ║  Es idempotente (CREATE OR REPLACE).                                      ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- Al cerrar un grupo, el backend devuelve al Borrador de la ruta lo que NADIE reclamó (renglones
-- sin dueño y sin tocar). Hoy lo hace en varios pasos desde JS: lee los renglones, busca o crea el
-- Borrador, y los muda por lotes SIN transacción. Entre la lectura y la escritura el Borrador
-- puede publicarse (finalizarBorrador) y los renglones terminarían en un despacho ya publicado, y
-- la verificación por unidad solo AVISA del desajuste cuando ya pasó. Acá es UNA transacción bajo
-- el lock por grupo de la 047, y la fila del Borrador queda bloqueada mientras se escribe en él.
--
-- QUÉ AGREGA
--   traslados_devolver_a_borrador(p_grupo, p_parte) -> jsonb
--       { movidos: int, borrador_id: uuid|null, desajustes: [] }
--       1. lock por grupo (PRIMERA sentencia; el mismo de la 047) y rechazo del grupo NULL;
--       2. la fila de la parte FOR UPDATE; TRASLADOS_PARTE_NO_EXISTE / TRASLADOS_PARTE_OTRO_GRUPO;
--          una parte que ya no está viva (estado fuera de Creado / En_recoleccion) o está
--          inactiva es un NO-OP: devuelve {0, null, []} sin mover ni crear nada (spec G3.7);
--       3. pre-conteo de lo movible; si es 0 devuelve {0, null, []} SIN tocar ningún Borrador;
--       4. busca el Borrador de la ruta (origen, destino) FOR UPDATE y, si no hay, lo crea con
--          INSERT ... ON CONFLICT (origen, destino) WHERE estado = 'Borrador' DO NOTHING. Si otro
--          admin lo creó en el medio, repite (máximo 3 vueltas). Sin Borrador tras 3 vueltas:
--          TRASLADOS_BORRADOR_NO_DISPONIBLE (409; es seguro reintentar cerrar el grupo).
--          Solo se escribe en una fila de estado 'Borrador': nunca en un despacho que YA estaba
--          publicado. Un Borrador que se publicó antes deja de coincidir y se toma o crea otro;
--          el FOR UPDATE hace esperar a reabrir / descartar sobre ese Borrador.
--          RESIDUAL aceptado: finalizarBorrador (PostgREST plano, Despacho.model.js) no toma el
--          lock por grupo. Si espera el lock de la fila del Borrador mientras esta función mueve
--          renglones, al confirmarse la transacción re-evalúa estado = 'Borrador' y publica el
--          Borrador INCLUYENDO los renglones devueltos. Exige dos admins sobre la misma ruta en el
--          mismo instante, y los renglones devueltos ya pertenecían al traslado;
--       5. bloquea los renglones de la parte (ORDER BY i.id FOR UPDATE OF i) y los muda con UN
--          UPDATE que aplica los MISMOS reinicios que el camino JS (CAMBIOS_DEVOLVER en
--          Despacho.model.js: la foto —bucket, clase, stock...— viaja intacta);
--       6. si no movió nada y esta llamada creó el Borrador, lo borra (no deja Borradores vacíos).
--
-- REGLAS DE LO MOVIBLE (mismas que `traslados_mover_a_continuacion` de la 047)
--   · Unidad = (despacho, codigo_item). Se muda la unidad ENTERA o no se muda: toda fila de la
--     unidad debe estar libre y sin tocar (traslados_item_sin_tocar, el predicado de la 047).
--   · X0: libre = NULLIF(asignado_a, '') IS NULL (la cadena vacía es "sin dueño", igual que NULL
--     y que `!f.asignado_a` en JS). Es la misma regla de la 049 y la 050.
--   · Lo asignado a alguien o ya tocado (cantidad, motivo, agotado) se queda donde está.
--
-- CAMBIO DE CONTRATO (spec G3.5): `desajustes` es SIEMPRE []. Un solo UPDATE bajo lock no puede
-- partir una unidad ni dejar renglones a medio mudar, así que ya no hay nada que verificar. El
-- backend sigue aceptando y mostrando `desajustes` cuando usa el camino JS de respaldo.
--
-- SERIALIZACIÓN Y LOCKS (spec GX.4)
-- pg_advisory_xact_lock(hashtext('traslados_grupo:' || grupo)) como PRIMERA sentencia (reentrante
-- en la misma sesión) y luego: fila de la parte -> fila del Borrador -> renglones (por id). La 047
-- bloquea los renglones por orden de prioridad y esta función por id: es seguro porque el lock
-- por grupo serializa contra la 047/049/050. `lock_timeout = '5s'` en la función: si no se consigue un lock en 5 s
-- falla con 55P03 y el backend responde 503 COLA_OCUPADA en vez de colgar el cierre del grupo.
-- RESIDUAL aceptado: las escrituras del picker sin lock (POST /recolectar) y las actualizaciones
-- masivas por PostgREST pueden cruzarse con el bloqueo ordenado de renglones y dar un deadlock
-- (40P01); el backend reintenta UNA vez (llamarRpc).
--
-- COMPATIBILIDAD (ADITIVO)
--   · Una función nueva; nada existente la referencia. Un backend viejo no la usa.
--   · El backend nuevo prueba la función; si no existe (PGRST202 / 42883 nombrándola) cae al
--     camino JS de siempre con un aviso en el log ("la ventana de carrera sigue abierta").
--   · Con la bandera `priorizacion.activa` apagada y para Machado el backend no la usa (cerrarGrupo
--     solo existe para grupos de Llano).
--   · No depende de la 049 ni de la 050; solo de la 047 (traslados_item_sin_tocar) y del índice
--     único parcial de Borrador por ruta (013, idx_despachos_borrador_unico).
--
-- SEGURIDAD: SECURITY DEFINER + search_path fijo; EXECUTE solo para service_role.
-- ORDEN DE DESPLIEGUE: cualquiera, pero ANTES de encender `priorizacion.activa`.
-- Una sola transacción: si algo falla no se aplica nada. La verificación del final va DESPUÉS del
-- COMMIT a propósito: el SQL Editor muestra el resultado de la ÚLTIMA sentencia.
-- ---------------------------------------------------------------------------

-- SET LOCAL limita la espera de locks del DDL a 3 s y se descarta solo al terminar la transacción.
BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION traslados_devolver_a_borrador(
  p_grupo  uuid,
  p_parte  uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_vacio     CONSTANT jsonb := '{"movidos":0,"borrador_id":null,"desajustes":[]}'::jsonb;
  v_cab       traslados_despachos%ROWTYPE;
  v_bor       traslados_despachos%ROWTYPE;
  v_creado    boolean := false;
  v_movibles  integer;
  v_movidos   integer;
  v_intento   integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_parte FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_cab.grupo_id IS DISTINCT FROM p_grupo THEN RAISE EXCEPTION 'TRASLADOS_PARTE_OTRO_GRUPO'; END IF;

  -- Parte que ya no está viva o está inactiva: no hay nada que devolver (no es un error).
  IF COALESCE(v_cab.estado, '') NOT IN ('Creado', 'En_recoleccion') OR v_cab.inactivo IS TRUE THEN RETURN v_vacio; END IF;

  -- Pre-conteo de lo movible (sin lock de renglones): si no hay nada NO se toca ningún Borrador.
  SELECT COUNT(*) INTO v_movibles
    FROM traslados_items i
   WHERE i.despacho_id = p_parte
     AND NULLIF(i.asignado_a, '') IS NULL
     AND NOT EXISTS (SELECT 1 FROM traslados_items h
                      WHERE h.despacho_id = i.despacho_id AND h.codigo_item = i.codigo_item
                        AND NOT (NULLIF(h.asignado_a, '') IS NULL
                                 AND traslados_item_sin_tocar(h.cantidad_despachador, h.motivo, h.agotado)));
  IF v_movibles = 0 THEN RETURN v_vacio; END IF;

  -- Borrador de la ruta: el existente (bloqueado) o uno nuevo. Dos admins a la vez: el índice
  -- único parcial deja pasar a uno solo; el otro repite y toma el ganador. Máximo 3 vueltas.
  FOR v_intento IN 1..3 LOOP
    SELECT * INTO v_bor FROM traslados_despachos
     WHERE estado = 'Borrador' AND origen = v_cab.origen AND destino = v_cab.destino
       FOR UPDATE;
    EXIT WHEN FOUND;

    INSERT INTO traslados_despachos (flujo, origen, destino, criterios, admin_id, despachador_id, estado)
    VALUES (COALESCE(v_cab.flujo, 'llano'), v_cab.origen, v_cab.destino, v_cab.criterios, v_cab.admin_id, NULL, 'Borrador')
    ON CONFLICT (origen, destino) WHERE estado = 'Borrador' DO NOTHING
    RETURNING * INTO v_bor;
    IF FOUND THEN v_creado := true; EXIT; END IF;
  END LOOP;
  IF v_bor.id IS NULL THEN RAISE EXCEPTION 'TRASLADOS_BORRADOR_NO_DISPONIBLE'; END IF;

  -- Renglones de la parte bloqueados en orden de id (antes del UPDATE, que los toca en cualquier orden).
  PERFORM i.id FROM traslados_items i WHERE i.despacho_id = p_parte ORDER BY i.id FOR UPDATE OF i;

  -- Mismos reinicios que CAMBIOS_DEVOLVER (Despacho.model.js): lo único que cambia es la parte.
  UPDATE traslados_items i
     SET despacho_id = v_bor.id,
         recolectado_por = NULL,
         cantidad_despachador = NULL,
         cantidad_suelta = NULL,
         motivo = NULL,
         agotado = false,
         asignado_a = NULL,
         asignado_at = NULL
   WHERE i.despacho_id = p_parte
     AND NULLIF(i.asignado_a, '') IS NULL
     AND NOT EXISTS (SELECT 1 FROM traslados_items h
                      WHERE h.despacho_id = i.despacho_id AND h.codigo_item = i.codigo_item
                        AND NOT (NULLIF(h.asignado_a, '') IS NULL
                                 AND traslados_item_sin_tocar(h.cantidad_despachador, h.motivo, h.agotado)));
  GET DIAGNOSTICS v_movidos = ROW_COUNT;

  IF v_movidos = 0 THEN
    -- Los renglones cambiaron de manos entre el pre-conteo y el bloqueo: no queda un Borrador vacío.
    IF v_creado THEN DELETE FROM traslados_despachos WHERE id = v_bor.id AND estado = 'Borrador'; END IF;
    RETURN v_vacio;
  END IF;

  RETURN jsonb_build_object('movidos', v_movidos, 'borrador_id', v_bor.id, 'desajustes', '[]'::jsonb);
END
$$;

REVOKE ALL ON FUNCTION traslados_devolver_a_borrador(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_devolver_a_borrador(uuid, uuid)
  TO service_role;

-- PostgREST cachea el esquema: sin esto supabase.rpc() puede responder PGRST202. La notificación
-- se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── Verificación (después del COMMIT: es la sentencia cuyo resultado muestra el Editor) ───
-- Esperado: funciones_esperadas_1 = 1 · ejecutables_por_anon_esperadas_0 = 0 ·
-- indice_borrador_esperado_1 = 1

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_devolver_a_borrador')   AS funciones_esperadas_1,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_devolver_a_borrador'
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                       AS ejecutables_por_anon_esperadas_0,
  (SELECT COUNT(*) FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'traslados_despachos'
      AND indexdef ILIKE '%UNIQUE%(origen, destino)%Borrador%')                   AS indice_borrador_esperado_1;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- El backend vuelve solo al camino JS anterior al no encontrar la función.
--
-- DROP FUNCTION IF EXISTS traslados_devolver_a_borrador(uuid, uuid);
