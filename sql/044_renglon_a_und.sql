-- ---------------------------------------------------------------------------
-- 044 — Pasar un renglón a UND con todo lo que ya tiene contado
-- ---------------------------------------------------------------------------
--
-- QUÉ RESUELVE
-- Piden 1 P25 (una paca de 25) y en la bodega hay una paca incompleta: 15 unidades.
-- Contado suelto, el panel ya lo resolvía: el renglón pasa a UND (25 pedidas, 15
-- despachadas). Dentro de una canastilla NO se podía, y era a propósito: lo que hay
-- en cada canastilla se guarda en la unidad del renglón, y cambiar la unidad sin
-- convertir esas filas dejaba "1" en la canastilla A1 leyéndose como 1 unidad
-- cuando eran 25. Resultado en la bodega: la paca incompleta no salía (24/11,
-- Parque → Llano: ARROZ SUPREMO 1 P25 → despachado 0 "inventario inflado").
--
-- QUÉ HACE
-- `traslados_renglon_a_und(item, despacho)` multiplica por el factor, EN UNA SOLA
-- TRANSACCIÓN, todo lo que está expresado en la unidad del renglón:
--   · cantidad_admin, cantidad_suelta y cantidad_despachador del renglón;
--   · la cantidad de cada canastilla (`traslados_contenedor_items`);
-- y deja el renglón en UND con factor 1.
--
-- POR QUÉ UNA FUNCIÓN Y NO VARIOS UPDATE DESDE NODE
-- supabase-js no tiene transacciones. Si el proceso se cae entre "el renglón ya
-- dice UND" y "las canastillas ya están multiplicadas", el traslado queda con
-- unidades mezcladas y nada lo detecta: el total sale mal y viaja así a SIESA.
--
-- IDEMPOTENTE: un renglón que ya está en UND (o con factor 1) no se toca. Un
-- reintento desde la cola del celular no multiplica dos veces. El FOR UPDATE
-- serializa a dos celulares que lo pidan a la vez: el segundo lo encuentra en UND.
--
-- CORRER ANTES DEL DEPLOY del backend que la usa (contenedores.service →
-- pasarRenglonAUnd). Sin ella, contar en UND dentro de una canastilla responde 500.
-- ---------------------------------------------------------------------------

create or replace function public.traslados_renglon_a_und(p_item_id uuid, p_despacho_id uuid)
returns jsonb
language plpgsql
as $$
declare
  r record;
  f numeric;
begin
  select id, unidad_medida, factor
    into r
    from public.traslados_items
   where id = p_item_id
     and despacho_id = p_despacho_id
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'codigo', 'RENGLON_FUERA_DEL_DESPACHO');
  end if;

  f := coalesce(r.factor, 1);
  if upper(coalesce(r.unidad_medida, 'UND')) = 'UND' or f <= 1 then
    return jsonb_build_object('ok', true, 'convertido', false, 'factor', 1);
  end if;

  update public.traslados_contenedor_items
     set cantidad = cantidad * f,
         updated_at = now()
   where item_id = p_item_id;

  update public.traslados_items
     set unidad_medida = 'UND',
         factor = 1,
         cantidad_admin = cantidad_admin * f,
         cantidad_suelta = cantidad_suelta * f,
         cantidad_despachador = cantidad_despachador * f
   where id = p_item_id;

  return jsonb_build_object(
    'ok', true,
    'convertido', true,
    'factor', f,
    'unidad_anterior', r.unidad_medida
  );
end;
$$;
