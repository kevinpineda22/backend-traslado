import { test } from "node:test";
import assert from "node:assert/strict";
import { enParalelo, limiteConcurrencia } from "../src/services/enParalelo.js";

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

test("procesa todos los elementos y nunca pasa el límite de concurrencia", async () => {
  let enVuelo = 0;
  let maximo = 0;
  const hechos = [];
  await enParalelo(
    Array.from({ length: 20 }, (_, i) => i),
    async (n) => {
      enVuelo++;
      maximo = Math.max(maximo, enVuelo);
      await esperar(2);
      hechos.push(n);
      enVuelo--;
    },
    4,
  );
  assert.equal(hechos.length, 20);
  assert.ok(maximo <= 4, `máximo en vuelo ${maximo}`);
  assert.ok(maximo > 1, "debería solapar");
});

test("ante un error deja de tomar elementos y relanza el primero", async () => {
  let llamadas = 0;
  const errorPrimero = new Error("primero");
  await assert.rejects(
    enParalelo(
      Array.from({ length: 30 }, (_, i) => i),
      async (n) => {
        llamadas++;
        if (n === 0) throw errorPrimero;
        await esperar(5);
      },
      6,
    ),
    (err) => err === errorPrimero,
  );
  assert.ok(llamadas <= 6, `se tomaron ${llamadas} elementos tras el error`);
});

test("lista vacía no llama a la tarea", async () => {
  let llamadas = 0;
  await enParalelo([], async () => llamadas++, 6);
  assert.equal(llamadas, 0);
});

test("limiteConcurrencia: valores inválidos caen al defecto y se acota arriba", () => {
  assert.equal(limiteConcurrencia(undefined), 6);
  assert.equal(limiteConcurrencia(""), 6);
  assert.equal(limiteConcurrencia("abc"), 6);
  assert.equal(limiteConcurrencia("0"), 6);
  assert.equal(limiteConcurrencia("-1"), 6, "un negativo no puede dejar 0 workers");
  assert.equal(limiteConcurrencia("-5"), 6);
  assert.equal(limiteConcurrencia("2.7"), 2);
  assert.equal(limiteConcurrencia("3"), 3);
  assert.equal(limiteConcurrencia("999"), 12);
  assert.equal(limiteConcurrencia("Infinity"), 12);
});
