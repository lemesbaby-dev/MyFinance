// node --test  (app.svelte.js usa runas do Svelte: compilamos com compileModule e rodamos sobre fake-indexeddb)
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';

globalThis.localStorage = { getItem: () => JSON.stringify({ url: '', token: 't' }), setItem() {} };
globalThis.addEventListener = () => {};
globalThis.document = { addEventListener() {}, visibilityState: 'hidden' };
// sem envio automático 1,5 s depois de cada gravação (o servidor falso só entra nos testes que pedem)
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...a) => (ms === 1500 ? 0 : realSetTimeout(f, ms, ...a));
let online = false;
let pullRev = 0;
let srv = null; // servidor falso com estado (testes de dois aparelhos); null = respostas fixas
globalThis.fetch = async (url, init) => {
  if (!online) throw new TypeError('offline');
  if (srv) {
    const body = srv.handle(url, init); // { http: 409|500, … } = resposta de erro
    return { ok: !body.http, status: body.http ?? 200, json: async () => body };
  }
  const body = init.method === 'POST'
    ? { results: JSON.parse(init.body).ops.map((o) => ({ op_id: o.op_id, status: 'ok' })) }
    : { changes: [], cursor: 0, more: false, rev: pullRev };
  return { ok: true, status: 200, json: async () => body };
};

const lib = (n) => new URL(`./${n}`, import.meta.url).href;
const dir = mkdtempSync(join(tmpdir(), 'app-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let code = readFileSync(new URL('./app.svelte.js', import.meta.url), 'utf8').replace(/from '\.\/([\w.]+)'/g, (m, n) => `from '${lib(n)}'`);
code = compileModule(code, { generate: 'client', filename: 'app.svelte.js' }).js.code
  .replace(/from 'svelte\/internal\/client'/g, `from '${new URL('../../node_modules/svelte/src/internal/client/index.js', import.meta.url).href}'`);
writeFileSync(join(dir, 'app.svelte.mjs'), code);

const db = await import('./db.js');
const sync = await import('./sync.js');
const A = await import(pathToFileURL(join(dir, 'app.svelte.mjs')).href);
const { app } = A;
const { addMonths, addDays, horizon, todayISO, occurrences, isValidISO, materialize } = await import('./finance.js');
const { uuidv7 } = await import('./uuid.js');

beforeEach(async () => {
  await A.idle();
  await db.closeDb();
  globalThis.indexedDB = new IDBFactory();
  A.clearApp();
  online = false;
  srv = null;
});

const Y = new Date().getFullYear();
const START = `${Y - 1}-01-31`; // dia 31, no passado: gera ocorrências vencidas e futuras até o horizonte
const byDate = (a, b) => a.date.localeCompare(b.date);
const occ = (rid) => app.transactions.filter((t) => t.recurrence_id === rid).sort(byDate);

async function seed(over = {}) {
  if (!app.accounts.length) await A.saveAccount(null, { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  const id = over.id ?? `rec${Math.random().toString(36).slice(2)}`;
  await db.save('recurrence', id, {
    kind: 'expense', description: 'Aluguel', amount_cents: 10000, account_id: app.accounts[0].id, category_id: null,
    frequency: 'monthly', interval_n: 1, start_date: START, end_date: null, active: true, generated_until: null, ...over,
  });
  await A.reload();
  await A.extendRecurrences();
  return app.recurrences.find((r) => r.id === id);
}
const rule = (id) => app.recurrences.find((r) => r.id === id);
const anchored = (start, d) => Array.from({ length: 60 }, (_, k) => addMonths(start, k)).includes(d);

test('1. offline na 1ª abertura NÃO marca synced; só push+pull completos marcam', async () => {
  await A.init({ id: 'u1', email: 'a@x.com' });
  await sync.sync(); // offline
  assert.equal(app.synced, false);
  assert.equal(await db.getMeta('synced', false), false);
  assert.equal((await sync.sync()).ok, false);

  online = true;
  assert.deepEqual(await sync.sync(), { ok: true });
  for (let i = 0; i < 50 && !app.synced; i++) await new Promise((r) => realSetTimeout(r, 10));
  assert.equal(app.synced, true);
  assert.equal(await db.getMeta('synced', false), true);
});

test('db.saveMany é tudo ou nada', async () => {
  await assert.rejects(db.saveMany([
    { kind: 'account', id: 'a', data: { name: 'ok' } },
    { kind: 'account', id: 'b', data: { f() {} } }, // não clonável: aborta a transação
  ]));
  assert.equal((await db.list('account')).length, 0);
  assert.equal(await db.pending(), 0);
});

test('createRecurrence: atômica (regra+ocorrências+fila) e idempotente', async () => {
  await A.saveAccount(null, { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  const before = await db.pending();
  await A.createRecurrence({ kind: 'expense', description: 'Gym', amount_cents: 9900, account_id: app.accounts[0].id, frequency: 'monthly', start_date: START });
  const r = app.recurrences[0];
  const txs = occ(r.id);
  assert.equal(r.generated_until, horizon(todayISO()));
  assert.ok(txs.length >= 24);
  assert.equal(await db.pending(), before + txs.length + 1);
  const n = await db.pending();
  await A.extendRecurrences();
  assert.equal(occ(r.id).length, txs.length, 'estender de novo não duplica');
  assert.equal(await db.pending(), n, 'nem regrava a regra');
  assert.equal(new Set(txs.map((t) => t.date)).size, txs.length);
});

test('extendRecurrences concorrente não duplica datas', async () => {
  await A.saveAccount(null, { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  const id = 'r-conc';
  await db.save('recurrence', id, { kind: 'expense', description: 'X', amount_cents: 1, account_id: app.accounts[0].id, category_id: null,
    frequency: 'monthly', interval_n: 1, start_date: START, end_date: null, active: true, generated_until: null });
  await A.reload();
  await Promise.all([A.extendRecurrences(), A.extendRecurrences(), A.extendRecurrences(), A.extendRecurrences()]);
  const dates = occ(id).map((t) => t.date);
  assert.ok(dates.length >= 24);
  assert.equal(new Set(dates).size, dates.length);
});

test('editRecurring one: só a ocorrência', async () => {
  const r = await seed();
  const t = occ(r.id)[5];
  await A.editRecurring(t, 'one', { description: 'Só esta', date: t.date });
  assert.equal(app.transactions.find((x) => x.id === t.id).description, 'Só esta');
  assert.equal(occ(r.id).filter((x) => x.description === 'Só esta').length, 1);
  assert.deepEqual(rule(r.id), r);
});

test('editRecurring following: corta a regra, mantém a clicada, copia a regra (dia 31, end_date) sem duplicar', async () => {
  const end = addMonths(START, 30);
  const r = await seed({ end_date: end });
  const all = occ(r.id);
  const t = all[5];
  const total = all.length;
  await A.editRecurring(t, 'following', { amount_cents: 20000, date: t.date, description: 'Aluguel', status: 'pending', paid_at: null });
  const old = rule(r.id);
  assert.equal(old.end_date, addDays(t.date, -1));
  assert.deepEqual(occ(r.id).map((x) => x.date), all.slice(0, 5).map((x) => x.date), 'sobram só as anteriores na regra antiga');

  const nr = app.recurrences.find((x) => x.id !== r.id);
  assert.equal(nr.start_date, START);
  assert.equal(nr.end_date, end);
  assert.equal(nr.amount_cents, 20000);
  assert.equal(nr.frequency, 'monthly');
  assert.ok(nr.generated_until >= horizon(todayISO()) || nr.generated_until >= end);
  const mine = occ(nr.id);
  assert.equal(mine[0].id, t.id, 'a clicada foi religada à regra nova');
  assert.equal(mine[0].amount_cents, 20000);
  assert.equal(mine.length + 5, total, 'mesmo total de ocorrências (até end_date)');
  const dates = mine.map((x) => x.date);
  assert.equal(new Set(dates).size, dates.length, 'sem datas duplicadas');
  for (const d of dates) assert.ok(anchored(START, d), `${d} deveria manter o dia-âncora 31`);
  assert.ok(dates.every((d) => d <= end));
  assert.ok(mine.slice(1).every((x) => x.amount_cents === 20000));
});

test('editRecurring following: religa as pendentes seguintes (mesmo id, notas e edições), sem duplicar nem sumir datas', async () => {
  const r = await seed();
  const all = occ(r.id);
  const [t, paid, noted, gone] = [all[5], all[6], all[7], all[8]];
  await A.setPaid(paid, true);
  await A.saveTx(noted.id, { notes: 'nota de março', description: 'Especial' }); // "só este"
  await A.deleteRecurring(gone, 'one');
  const datesOf = () => app.transactions.filter((x) => x.recurrence_id).map((x) => x.date).sort();
  const before = datesOf();
  await A.editRecurring(app.transactions.find((x) => x.id === t.id), 'following', { amount_cents: 20000, date: t.date, description: 'Aluguel' });

  const nr = app.recurrences.find((x) => x.id !== r.id);
  const now = app.transactions.find((x) => x.id === noted.id);
  assert.ok(now, 'a ocorrência seguinte mantém o id');
  assert.deepEqual([now.notes, now.description, now.amount_cents, now.recurrence_id], ['nota de março', 'Especial', 20000, nr.id]);
  assert.deepEqual(datesOf(), before, 'nenhuma data duplica, some ou volta depois de excluída');
  const p = app.transactions.find((x) => x.id === paid.id);
  assert.deepEqual([p.recurrence_id, p.amount_cents], [r.id, 10000], 'paga continua na regra antiga');
  assert.equal(rule(r.id).end_date, addDays(t.date, -1));
  assert.equal(nr.generated_until, r.generated_until, 'regra nova herda o generated_until');
  for (const id of [r.id, nr.id]) assert.equal(new Set(occ(id).map((x) => x.date)).size, occ(id).length, 'data única por regra');

  const n = await db.pending();
  await A.extendRecurrences();
  assert.deepEqual(datesOf(), before, 'estender não regera nada');
  assert.equal(await db.pending(), n);
});

test('editRecurring following em ocorrência paga ou na 1ª ocorrência', async () => {
  const r = await seed();
  const all = occ(r.id);
  await A.setPaid(all[3], true);
  await A.editRecurring(app.transactions.find((x) => x.id === all[3].id), 'following', { amount_cents: 777, date: all[3].date });
  assert.equal(app.recurrences.length, 1, 'paga: só esta, sem regra nova');
  assert.equal(app.transactions.find((x) => x.id === all[3].id).amount_cents, 777);
  assert.equal(occ(r.id).filter((x) => x.amount_cents === 777).length, 1);
  assert.equal(rule(r.id).end_date, null);

  await A.editRecurring(all[0], 'following', { amount_cents: 555, date: all[0].date });
  assert.equal(app.recurrences.length, 1, '1ª ocorrência = regra inteira');
  assert.equal(rule(r.id).amount_cents, 555);
  assert.ok(occ(r.id).filter((x) => x.status === 'pending').every((x) => x.amount_cents === 555 || x.id === all[3].id));
});

test('editRecurring all: só campos compartilhados que mudaram; pagas intactas; clicada recebe tudo', async () => {
  const r = await seed();
  const all = occ(r.id);
  await A.setPaid(all[1], true);
  await A.saveTx(all[2].id, { description: 'Especial' }); // edição individual anterior
  const t = app.transactions.find((x) => x.id === all[6].id);
  const newDate = addDays(t.date, 3);
  await A.editRecurring(t, 'all', { description: t.description, amount_cents: 5000, account_id: t.account_id, category_id: null, date: newDate });
  assert.equal(rule(r.id).amount_cents, 5000);
  assert.equal(rule(r.id).description, 'Aluguel');
  const now = Object.fromEntries(occ(r.id).map((x) => [x.id, x]));
  assert.equal(now[all[1].id].amount_cents, 10000, 'paga não muda');
  assert.equal(now[all[2].id].description, 'Especial', 'campo que não mudou não é propagado');
  assert.equal(now[all[2].id].amount_cents, 5000);
  assert.equal(now[all[8].id].amount_cents, 5000);
  assert.equal(now[t.id].date, newDate, 'a clicada recebe a data');
  assert.equal(now[all[7].id].date, all[7].date, 'as outras não mudam de data');
});

test('deleteRecurring: one / following / all, pago e end_date', async () => {
  const r = await seed();
  const all = occ(r.id);
  await A.setPaid(all[2], true);
  await A.deleteRecurring(app.transactions.find((x) => x.id === all[2].id), 'all'); // paga: só esta
  assert.equal(occ(r.id).length, all.length - 1);
  assert.equal(rule(r.id).active, true);

  await A.deleteRecurring(all[4], 'one');
  assert.equal(occ(r.id).length, all.length - 2);

  await A.deleteRecurring(all[8], 'following');
  assert.deepEqual(occ(r.id).map((x) => x.date), all.slice(0, 8).filter((x) => x.id !== all[2].id && x.id !== all[4].id).map((x) => x.date));
  assert.equal(rule(r.id).end_date, addDays(all[8].date, -1));
  assert.equal(rule(r.id).active, true);

  await A.setPaid(all[0], true);
  await A.deleteRecurring(app.transactions.find((x) => x.id === all[5].id), 'all');
  assert.deepEqual(occ(r.id).map((x) => x.id), [all[0].id]);
  assert.ok(occ(r.id).every((x) => x.status === 'paid'));
  assert.equal(rule(r.id).active, false);
  await A.extendRecurrences();
  assert.ok(occ(r.id).every((x) => x.status === 'paid'), 'regra encerrada não gera mais');
});

test('deleteRecurring following na 1ª ocorrência desativa a regra', async () => {
  const r = await seed();
  await A.deleteRecurring(occ(r.id)[0], 'following');
  assert.equal(occ(r.id).length, 0);
  assert.equal(rule(r.id).active, false);
});

test('deleteCategory: cascata atômica (lançamentos, recorrências e filhas soltam a referência)', async () => {
  await A.saveAccount(null, { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  await A.saveCategory('cat1', { name: 'Casa', kind: 'expense' });
  await A.saveCategory('cat2', { name: 'Luz', kind: 'expense', parent_id: 'cat1' });
  const r = await seed({ category_id: 'cat1' });
  await A.saveTx(null, { kind: 'expense', description: 'x', amount_cents: 1, date: START, account_id: app.accounts[0].id, category_id: 'cat1' });
  await A.deleteCategory('cat1');
  assert.deepEqual(app.categories.map((c) => c.id), ['cat2']);
  assert.equal(app.categories[0].parent_id, null);
  assert.equal(rule(r.id).category_id, null);
  assert.ok(app.transactions.every((t) => t.category_id === null));
  const ops = await db.nextOps(1000);
  assert.ok(ops.some((o) => o.kind === 'category' && o.id === 'cat1' && o.action === 'delete'));
});

// O servidor valida referências: a regra precisa chegar ANTES dos lançamentos que a citam.
// (Regressão real: com a regra no fim da fila, todas as ocorrências voltavam "recorrência inválida".)
async function assertRuleBeforeOccurrences() {
  const ops = await db.nextOps(100000);
  const firstRule = new Map();
  ops.forEach((o, i) => { if (o.kind === 'recurrence' && o.action === 'upsert' && !firstRule.has(o.id)) firstRule.set(o.id, i); });
  let checked = 0;
  ops.forEach((o, i) => {
    const rid = o.kind === 'transaction' && o.action === 'upsert' ? o.data.recurrence_id : null;
    if (rid && firstRule.has(rid)) {
      checked++;
      assert.ok(firstRule.get(rid) < i, `lançamento ${o.id} na posição ${i} antes da regra ${rid} (${firstRule.get(rid)})`);
    }
  });
  assert.ok(checked > 0, 'o teste precisa ter verificado alguma ocorrência');
}

test('ordem da fila: regra antes das ocorrências (criar e "este e os próximos")', async () => {
  await A.saveAccount(null, { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  await A.createRecurrence({ kind: 'expense', description: 'Gym', amount_cents: 9900, account_id: app.accounts[0].id, frequency: 'monthly', start_date: START });
  await assertRuleBeforeOccurrences();
  const r = app.recurrences[0];
  const t = occ(r.id)[5];
  await A.editRecurring(t, 'following', { amount_cents: 12000, date: t.date, description: 'Gym', status: 'pending', paid_at: null });
  await assertRuleBeforeOccurrences();
});

test('recusados: ids ficam em app.rejectedIds até descartar ou corrigir', async () => {
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  await A.saveTx('t1', { kind: 'expense', description: 'x', amount_cents: 500, date: START, account_id: 'acc' });
  await db.settle({ ack: [], rejected: [{ kind: 'transaction', id: 't1', action: 'upsert', error: 'cota' }] });
  await A.reload();
  assert.deepEqual([...app.rejectedIds], ['t1']);
  assert.equal(app.rejected.length, 1);

  await A.saveTx('t1', { description: 'corrigido' }); // corrigir tira da lista
  assert.equal(app.rejectedIds.size, 0);
  assert.equal(app.rejected.length, 0);

  await db.settle({ ack: [], rejected: [{ kind: 'transaction', id: 't1', action: 'upsert', error: 'cota' }] });
  await A.reload();
  await A.dismissRejected(0); // descartar: some a cópia local que nunca chegou ao servidor
  assert.equal(app.rejectedIds.size, 0);
  assert.equal(app.transactions.some((t) => t.id === 't1'), false);
});

test('gravações locais respeitam os limites do servidor (valor < 1e14, data 1900..2200)', async () => {
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  const base = { kind: 'expense', description: 'x', amount_cents: 100, date: START, account_id: 'acc' };
  await assert.rejects(A.saveTx(null, { ...base, amount_cents: 1e14 }), /Valor inválido/);
  await assert.rejects(A.saveTx(null, { ...base, amount_cents: 0 }), /Valor inválido/);
  await assert.rejects(A.saveTx(null, { ...base, date: '0050-01-01' }), /Data inválida/);
  await assert.rejects(A.saveTx(null, { ...base, date: '2026-02-30' }), /Data inválida/);
  await assert.rejects(A.saveAccount(null, { name: 'x', type: 'cash', initial_balance_cents: -1e14 }), /Saldo inicial/);
  await assert.rejects(A.createInstallments({ ...base, date: '2200-12-31' }, 3), /fora do intervalo/);
  assert.equal(app.transactions.length, 0, 'nada foi gravado');
  await A.saveTx(null, { ...base, amount_cents: 1e14 - 1 });
  assert.equal(app.transactions.length, 1);
});

test('adjustAccount: lança despesa efetivada, cria a categoria de sistema uma vez e some ao excluir', async () => {
  await A.init({ id: 'u1', email: 'a@x.com' });
  await A.saveAccount(null, { name: 'Conta', type: 'checking', initial_balance_cents: 600000 });
  const acc = app.accounts[0];
  const r = await A.adjustAccount(acc.id, 500000);
  assert.deepEqual([r.kind, r.amount_cents], ['expense', 100000]);
  const t = app.transactions.find((x) => x.id === r.id);
  assert.equal(t.is_adjustment, true);
  assert.equal(t.status, 'paid');
  assert.equal(t.category_id, A.adjustCategoryId('expense'));
  assert.equal(app.categories.filter((c) => c.is_system).length, 1);
  assert.equal(await A.adjustAccount(acc.id, 500000), null); // já confere
  await A.adjustAccount(acc.id, 520000); // receita de 200 reaproveita categoria diferente (income)
  assert.equal(app.categories.filter((c) => c.is_system).length, 2);
  await A.deleteTx(t);
  await assert.rejects(A.deleteCategory(A.adjustCategoryId('expense')));
});

test('createRecurrence: intervalo 2 pula um mês sim, um não', async () => {
  await A.saveAccount(null, { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  await A.createRecurrence({ kind: 'expense', description: 'Bimestral', amount_cents: 5000, account_id: app.accounts[0].id, frequency: 'monthly', interval_n: 2, start_date: START });
  const r = app.recurrences[0];
  assert.equal(r.interval_n, 2);
  assert.deepEqual(occ(r.id).slice(0, 4).map((t) => t.date), [0, 2, 4, 6].map((k) => addMonths(START, k)));
});

test('createRecurrence: data final corta as ocorrências; antes do início é recusada', async () => {
  await A.saveAccount(null, { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  const base = { kind: 'expense', description: 'Curso', amount_cents: 5000, account_id: app.accounts[0].id, frequency: 'monthly', start_date: START };
  const end = addDays(addMonths(START, 3), -1); // véspera da 4ª ocorrência
  await A.createRecurrence({ ...base, end_date: end });
  const r = app.recurrences[0];
  assert.equal(r.end_date, end);
  assert.deepEqual(occ(r.id).map((t) => t.date), [0, 1, 2].map((k) => addMonths(START, k)));
  await assert.rejects(A.createRecurrence({ ...base, end_date: addDays(START, -1) }), /data final/);
  assert.equal(app.recurrences.length, 1, 'regra inválida não é gravada');
  // regra já gerada até a 2ª ocorrência: estender (dentro do seed) cria só a 3ª e para na data final
  const s = await seed({ end_date: end, generated_until: addMonths(START, 1) });
  assert.deepEqual(occ(s.id).map((t) => t.date), [addMonths(START, 2)], 'estender não passa da data final');
});

test('notas: persistem, são preservadas na edição, limpam com vazio e vão em todas as parcelas', async () => {
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  const base = { kind: 'expense', description: 'Mercado', amount_cents: 100, date: START, account_id: 'acc' };
  await A.saveTx(null, { ...base, notes: 'nota fiscal 123' });
  const id = app.transactions[0].id;
  assert.equal(app.transactions[0].notes, 'nota fiscal 123');
  await A.saveTx(id, { amount_cents: 200 }); // edição sem o campo: preserva
  assert.equal(app.transactions[0].notes, 'nota fiscal 123');
  await A.saveTx(id, { notes: '' }); // limpar
  assert.equal(app.transactions[0].notes, '');
  await A.createInstallments({ ...base, description: 'TV', notes: 'garantia até 2030' }, 3);
  const parts = app.transactions.filter((t) => t.installment_group);
  assert.deepEqual(parts.map((t) => t.notes), Array(3).fill('garantia até 2030'));
});

test('notas em ocorrência de recorrência valem só para ela, mesmo editando "todos"', async () => {
  const r = await seed();
  const t = occ(r.id).find((x) => x.date > todayISO());
  await A.editRecurring(t, 'all', { description: 'Aluguel novo', notes: 'reajuste', date: t.date });
  const all = occ(r.id);
  assert.equal(all.find((x) => x.id === t.id).notes, 'reajuste');
  assert.equal(all.filter((x) => x.notes).length, 1);
  assert.equal(rule(r.id).description, 'Aluguel novo');
  assert.ok(!('notes' in rule(r.id)), 'regra não ganha campo novo');
});

test('extendRecurrences não regrava regra recusada (senão o push a recriaria todo dia)', async () => {
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  const data = { kind: 'expense', description: 'Aluguel', amount_cents: 10000, account_id: 'acc', category_id: null,
    frequency: 'monthly', interval_n: 1, start_date: START, end_date: null, active: true, generated_until: null };
  await db.save('recurrence', 'ok', data);
  await db.save('recurrence', 'recusada', data);
  // a regra saiu da fila como recusada (ex.: excluída em outro aparelho); a cópia local espera o usuário
  await db.settle({ ack: (await db.nextOps(10)).map((o) => o.seq), rejected: [{ kind: 'recurrence', id: 'recusada', action: 'upsert', error: 'foi excluído em outro aparelho' }] });
  await A.reload();
  await A.extendRecurrences();
  assert.ok(occ('ok').length > 0, 'as outras regras seguem gerando');
  assert.equal(occ('recusada').length, 0);
  assert.equal((await db.nextOps(1000)).some((o) => o.id === 'recusada' || o.data?.recurrence_id === 'recusada'), false, 'nada da regra recusada volta para a fila');
  assert.equal((await db.getMeta('rejected')).length, 1, 'e ela continua recusada');
});

// ---------- issue #29: aparelho com cópia antiga não desfaz o encerramento de uma regra ----------

// Servidor falso com estado: documento inteiro (o último vence), rev crescente, tombstone e o índice único de ocorrências.
// `protect` liga as duas regras do servidor real para regra que mudou depois do cursor do push (store/sync.go):
// a regra não é reaberta e ocorrência pendente nova além do encerramento volta `conflict`. Sem ela é o servidor antigo.
// ATENÇÃO: isto é uma REIMPLEMENTAÇÃO em JS da regra do servidor, não o servidor. A fonte da verdade é
// `staleRule`/`pastEnd` em backend/internal/store/sync.go, testada em backend/internal/api/stale_test.go; ao mudar a
// regra lá, mude aqui também (os testes daqui provam o comportamento do app, não o do servidor).
function fakeServer(protect) {
  const s = { rev: 0, gcRev: 0, rows: new Map(), ops: [], seen: new Set() }; // gcRev: marco do GC (cursor menor que ele recebe 409 resync)
  const resync = { http: 409, error: 'aparelho muito tempo sem sincronizar', resync: true };
  const row = (kind, id) => s.rows.get(kind + '/' + id);
  s.put = (kind, id, data) => s.rows.set(kind + '/' + id, { kind, id, rev: ++s.rev, deleted: false, data });
  s.del = (kind, id) => s.rows.set(kind + '/' + id, { kind, id, rev: ++s.rev, deleted: true, data: {} });
  s.live = (kind) => [...s.rows.values()].filter((r) => r.kind === kind && !r.deleted).map((r) => ({ id: r.id, ...r.data })).sort((a, b) => a.id.localeCompare(b.id));
  s.handle = (url, init) => {
    if (init.method !== 'POST') {
      const q = new URL(url, 'http://x').searchParams;
      const since = Number(q.get('since'));
      if (since < s.gcRev && q.get('full') !== '1') return resync;
      const changes = [...s.rows.values()].filter((r) => r.rev > since).sort((a, b) => a.rev - b.rev);
      return { changes, cursor: changes.at(-1)?.rev ?? since, more: false, rev: s.rev };
    }
    const { ops, cursor = 0 } = JSON.parse(init.body);
    // servidor antigo (sem `protect`) é também anterior à issue #26: recusa o campo `base_rev`, como qualquer desconhecido
    if (!protect && ops.some((o) => 'base_rev' in o)) return { http: 400, error: 'JSON inválido: json: unknown field "base_rev"' };
    if (cursor < s.gcRev) return resync;
    const verdict = new Map(); // decidido no 1º contato do lote com a regra: o próprio lote não a "atualiza"
    const stale = (id, rev) => protect && (verdict.has(id) ? verdict : verdict.set(id, rev > cursor)).get(id);
    const min = (a, b) => (a && b ? (a < b ? a : b) : a ?? b);
    const own = new Map(); // issue #26: rev que este lote deixou em cada documento (base das operações seguintes dele)
    const one = (op) => {
      s.ops.push(op);
      const k = op.kind + '/' + op.id;
      const res = (status, rev) => (rev !== undefined && own.set(k, rev), { op_id: op.op_id, status, ...(protect && rev !== undefined && { rev }) });
      const old = row(op.kind, op.id);
      if (op.base_rev < 0) return { ...res('rejected'), error: 'base_rev inválido' };
      // reenvio (op_id já aplicado): nada é gravado; devolve o rev só se o documento ainda é o que a operação deixou
      if (s.seen.has(op.op_id)) return res('dup', old && (op.action === 'delete' ? old.deleted : !old.deleted && JSON.stringify(old.data) === JSON.stringify(op.data)) ? old.rev : undefined);
      // issue #26 (`apply` em store/sync.go): operação com `base_rev` anterior ao rev do documento não é aplicada (`stale`)
      const base = own.has(k) && op.base_rev !== undefined ? own.get(k) : op.base_rev;
      const behind = base !== undefined && old && !old.deleted && base < old.rev;
      const conflict = () => ({ ...res('stale'), rev: old.rev, data: old.data });
      if (op.action === 'delete') {
        if (!old || old.deleted) return res('ok');
        return behind ? conflict() : (s.del(op.kind, op.id), res('ok', s.rev));
      }
      if (old?.deleted) return res('gone');
      let data = op.data;
      if (base !== undefined && old) {
        if (JSON.stringify(old.data) === JSON.stringify(data)) return res('ok', old.rev);
        if (behind) return conflict();
      }
      if (op.kind === 'recurrence' && stale(op.id, old?.rev ?? 0) && old && base === undefined) {
        const c = old.data;
        data = { ...data, end_date: min(c.end_date, data.end_date), active: c.active && data.active,
          generated_until: [c.generated_until ?? '', data.generated_until ?? ''].sort()[1] || null };
      }
      if (op.kind === 'transaction' && !old && data.recurrence_id) {
        const r = row('recurrence', data.recurrence_id);
        if (!r || r.deleted) return { ...res('rejected'), error: 'recurrence_id não existe' };
        const c = r.data;
        if (data.status === 'pending' && stale(r.id, r.rev) && (!c.active || (c.end_date && data.date > c.end_date))) return res('conflict');
        if (s.live('transaction').some((t) => t.recurrence_id === data.recurrence_id && t.date === data.date)) return res('conflict');
      }
      s.put(op.kind, op.id, data);
      return res('ok', s.rev);
    };
    // só `ok` entra em sync_ops, como no servidor real
    return { results: ops.map((op) => {
      const out = one(op);
      if (out.status === 'ok') s.seen.add(op.op_id);
      return out;
    }) };
  };
  return s;
}

const RULE = { kind: 'expense', description: 'Aluguel', amount_cents: 10000, account_id: 'acc', category_id: null,
  frequency: 'monthly', interval_n: 1, start_date: START, end_date: null, active: true, generated_until: null };
const plain = (list) => JSON.parse(JSON.stringify([...list].sort((a, b) => a.id.localeCompare(b.id))));
// algumas rodadas de sincronização, esperando o que o onStatus dispara (recarga e extensão das recorrências)
async function settle() {
  for (let i = 0; i < 4; i++) {
    await sync.sync();
    await new Promise((r) => realSetTimeout(r, 20));
    await A.idle();
  }
}

/**
 * Dois aparelhos. B (este app) sincronizou pela última vez há 2 meses: a cópia local dele é o servidor daquele dia.
 * Depois A, no servidor, encerrou a regra r1:
 *  following  "excluir esta e as próximas": r1 ganha end_date e as pendentes seguintes saem
 *  all        "excluir todas": r1 fica active:false e todas as pendentes saem
 *  allExt     o mesmo, mas A abriu o app hoje e estendeu r1 até o horizonte antes de excluir (é o caso comum: o
 *             `generated_until` do servidor fica à frente do de B)
 *  allEnd     "excluir todas" numa regra criada com data final (daqui a 3 anos): o `end_date` fica, só `active` muda
 *  none       ninguém encerrou nada (B só ficou parado)
 *  split      "editar esta e as próximas": r1 ganha end_date e as pendentes seguintes passam para a regra nova r2,
 *             que já gerou até o horizonte de hoje (as mesmas datas que a cópia antiga de B geraria em r1)
 */
async function twoDevices(protect, ending) {
  srv = fakeServer(protect);
  const today = todayISO();
  const genOld = addMonths(today, ending === 'none' ? 8 : 10); // horizonte de B na última abertura
  srv.put('account', 'acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0, archived: false });
  const base = ending === 'allEnd' ? { ...RULE, end_date: addMonths(today, 36) } : RULE;
  const m = materialize({ ...base, id: 'r1' }, genOld, uuidv7);
  const r1 = { ...base, generated_until: m.generated_until };
  srv.put('recurrence', 'r1', r1);
  m.txs.forEach((t) => srv.put('transaction', t.id, t.data));
  srv.put('transaction', m.txs[0].id, { ...m.txs[0].data, status: 'paid', paid_at: m.txs[0].data.date }); // efetivada
  srv.put('transaction', m.txs[1].id, { ...m.txs[1].data, amount_cents: 12345, notes: 'combinado' }); // editada, atrasada
  await db.ensureUser('u1');
  await db.applyChanges([...srv.rows.values()], srv.rev);

  const end = addDays(today, -40);
  if (ending === 'none') return { genOld, end, txs: srv.live('transaction'), recs: srv.live('recurrence') };
  const all = ending === 'all' || ending === 'allExt' || ending === 'allEnd';
  const after = srv.live('transaction').filter((t) => t.status === 'pending' && (all || t.date > end));
  if (all) srv.put('recurrence', 'r1', { ...r1, active: false, generated_until: ending === 'allExt' ? horizon(today) : r1.generated_until });
  else srv.put('recurrence', 'r1', { ...r1, end_date: end });
  if (ending === 'split') {
    const more = materialize({ ...RULE, id: 'r2', amount_cents: 20000, generated_until: genOld }, horizon(today), uuidv7);
    assert.ok(more.txs.length > 0, 'r2 tem datas além do horizonte antigo de B');
    srv.put('recurrence', 'r2', { ...RULE, amount_cents: 20000, generated_until: more.generated_until });
    after.forEach(({ id, ...t }) => srv.put('transaction', id, { ...t, amount_cents: 20000, recurrence_id: 'r2' }));
    more.txs.forEach((t) => srv.put('transaction', t.id, t.data));
  } else after.forEach((t) => srv.del('transaction', t.id));
  return { genOld, end, txs: srv.live('transaction'), recs: srv.live('recurrence') };
}

const noDuplicates = () => {
  const seen = new Set();
  for (const t of app.transactions.filter((x) => x.recurrence_id && x.status === 'pending')) {
    assert.equal(seen.has(t.date), false, `duas ocorrências pendentes em ${t.date}`);
    seen.add(t.date);
  }
};

for (const ending of ['following', 'all', 'allExt', 'allEnd', 'split']) {
  test(`#29 com rede (${ending}): a cópia antiga não estende antes do 1º pull; o encerramento feito em outro aparelho fica`, async () => {
    const was = await twoDevices(false, ending); // servidor antigo, sem proteção: a correção é só do app
    online = true;
    await A.init({ id: 'u1', email: 'a@x.com' });
    await settle();
    assert.deepEqual(srv.ops, [], 'B não enviou nada: a regra chegou encerrada antes de qualquer extensão');
    assert.deepEqual(srv.live('recurrence'), was.recs, 'regra intacta no servidor');
    assert.deepEqual(srv.live('transaction'), was.txs, 'lançamentos intactos no servidor');
    assert.deepEqual(plain(app.recurrences), was.recs);
    assert.deepEqual(plain(app.transactions), was.txs);
    noDuplicates();
  });

  test(`#29 sem rede (${ending}): B estende offline e sincroniza depois; o servidor mantém o encerramento e não sobram duplicatas`, () => offlineThenSync(ending));
}

// O app manda as ocorrências antes da regra, mas o servidor não pode depender disso (com a regra na frente, o
// `generated_until` gravado sobe para o de B antes de as ocorrências serem julgadas).
test('#29 sem rede (all, regra antes das ocorrências na fila): as pendentes da cópia antiga não entram', () => offlineThenSync('all', { ruleFirst: true }));

async function offlineThenSync(ending, { ruleFirst = false, gc = false } = {}) {
  const was = await twoDevices(true, ending);
  if (gc) srv.gcRev = srv.rev; // o marco do GC passou do cursor de B: push e pull incremental dão 409
  if (ruleFirst) {
    const r1 = await db.get('recurrence', 'r1');
    const m = materialize(r1, horizon(todayISO()), uuidv7);
    const { id, ...data } = r1;
    // com a marca `auto`, como a extensão de verdade grava: sem ela seria edição do usuário e, desde a #26, viraria aviso de conflito
    await db.saveMany([{ kind: 'recurrence', id, data: { ...data, generated_until: m.generated_until } }, ...m.txs.map((t) => ({ kind: 'transaction', id: t.id, data: t.data }))].map((i) => ({ ...i, auto: true })));
  }
  await A.init({ id: 'u1', email: 'a@x.com' });
  await settle(); // offline: o app abre e estende com a cópia que tem
  const extra = occ('r1').filter((t) => t.date > was.genOld);
  assert.ok(extra.length > 0, 'offline o app segue estendendo');
  await A.setPaid(extra[0], true); // o usuário efetivou uma das ocorrências que B gerou

  online = true;
  await settle();
  assert.equal(await db.pending(), 0);
  // o servidor real recusa campo desconhecido (DisallowUnknownFields): as marcas locais da fila não podem ir no push
  assert.ok(srv.ops.length > 0);
  assert.deepEqual(srv.ops.filter((o) => 'seq' in o || 'create' in o || 'auto' in o), [], 'nenhuma operação enviada leva seq, create ou auto');
  assert.deepEqual(plain(app.rejected), [], 'nada vira "recusado" no aparelho antigo');
  const r1 = srv.live('recurrence')[0];
  assert.deepEqual([r1.end_date, r1.active], [was.recs[0].end_date, was.recs[0].active], 'o encerramento não foi desfeito');
  const paid = { ...extra[0], status: 'paid', paid_at: todayISO() };
  assert.deepEqual(srv.live('transaction'), plain([...was.txs, paid]), 'só a efetivada entrou; o que A deixou (efetivada, editada, religadas) não mudou');
  assert.deepEqual(plain(app.transactions), srv.live('transaction'), 'a cópia local ficou igual ao servidor');
  assert.deepEqual(plain(app.recurrences), srv.live('recurrence'));
  noDuplicates();
  const n = srv.ops.length;
  await settle();
  assert.equal(srv.ops.length, n, 'sem laço: nada é reenviado depois');
}

// I1 do review do PR #36: B ficou parado além da retenção do GC (#31). O push dá 409, a cópia local é trocada pela do
// servidor e a fila sobe com o cursor NOVO: para o servidor B está em dia e a proteção de cópia antiga não atua.
// Quem segura é o app: a extensão automática feita sobre a cópia trocada sai da fila (db.replaceAll) e é refeita depois.
for (const ending of ['following', 'all', 'allExt', 'allEnd', 'split']) {
  test(`#29 sem rede + ressincronização 409 (${ending}): a extensão da cópia trocada não reabre a regra`, () => offlineThenSync(ending, { gc: true }));
}

// B parado além da retenção, sem ninguém ter encerrado nada. `touchRule`: o usuário editou a regra offline.
async function staleBeyondGc(touchRule) {
  const was = await twoDevices(true, 'none');
  srv.put('account', 'acc', srv.rows.get('account/acc').data); // A gravou algo depois do último pull de B…
  srv.gcRev = srv.rev; // …e o marco do GC passou do cursor de B
  await A.init({ id: 'u1', email: 'a@x.com' });
  await settle(); // offline: estende
  const [paid, edited, ...auto] = occ('r1').filter((t) => t.date > was.genOld);
  assert.ok(auto.length > 0);
  await A.setPaid(paid, true);
  await A.saveTx(edited.id, { notes: 'combinado' }); // edição do usuário numa pendente gerada
  if (touchRule) { // edição real do usuário na regra (o documento inteiro, já com o `generated_until` da extensão)
    const { id, ...data } = rule('r1');
    await sync.save('recurrence', id, { ...data, description: 'Aluguel novo' });
  }
  const mark = srv.ops.length;

  online = true;
  await settle();
  assert.equal(await db.pending(), 0);
  assert.deepEqual(plain(app.rejected), []);
  const mine = srv.live('transaction').filter((t) => t.date > was.genOld);
  for (const [t, status, notes] of [[paid, 'paid', ''], [edited, 'pending', 'combinado']]) {
    const got = mine.find((x) => x.id === t.id);
    assert.deepEqual([got?.status, got?.notes], [status, notes], 'o que o usuário tocou chega com o mesmo id');
  }
  assert.deepEqual(plain(app.transactions), srv.live('transaction'), 'a cópia local ficou igual ao servidor');
  assert.deepEqual(plain(app.recurrences), srv.live('recurrence'));
  noDuplicates();
  return { was, auto, sent: srv.ops.slice(mark), mine };
}

test('#29 ressincronização 409 sem encerramento: a extensão automática sai da fila e é refeita sobre a regra do servidor', async () => {
  const { auto, sent, mine } = await staleBeyondGc(false);
  const ids = new Set(sent.map((o) => o.id));
  assert.equal(auto.some((t) => ids.has(t.id)), false, 'as pendentes geradas sobre a cópia trocada não foram enviadas');
  assert.deepEqual([rule('r1').generated_until, rule('r1').active, rule('r1').end_date], [horizon(todayISO()), true, null]);
  assert.deepEqual(mine.map((t) => t.date).sort(), [...new Set(mine.map((t) => t.date))].sort(), 'uma por data');
  assert.equal(mine.length, auto.length + 2, 'a extensão refeita cobre as mesmas datas');
});

test('#29 ressincronização 409: regra que o usuário editou offline não sai da fila, nem as ocorrências que ela gerou', async () => {
  const { auto, mine } = await staleBeyondGc(true);
  assert.equal(rule('r1').description, 'Aluguel novo', 'a edição do usuário chegou');
  // a regra editada leva o `generated_until` da extensão: se as ocorrências saíssem da fila, ninguém as geraria de novo
  assert.equal(auto.every((t) => mine.some((x) => x.id === t.id)), true, 'todas as ocorrências da extensão chegaram, com o mesmo id');
});

// S2 do re-review do PR #36: fixa o comportamento atual, que não perde nada mas avisa uma vez por ocorrência.
test('#29 ressincronização 409 e o servidor não tem mais a regra: a extensão automática vira "recusado", nada é recriado', async () => {
  const was = await twoDevices(true, 'none');
  const acc = srv.rows.get('account/acc').data;
  srv.rows.clear(); // "começar do zero" em outro aparelho, e o GC já limpou os tombstones…
  srv.put('account', 'acc', acc); // …e a conta foi criada de novo depois
  srv.gcRev = srv.rev;
  await A.init({ id: 'u1', email: 'a@x.com' });
  await settle(); // offline: estende
  const extra = occ('r1').filter((t) => t.date > was.genOld);
  assert.ok(extra.length > 0);

  online = true;
  await settle();
  assert.equal(await db.pending(), 0);
  assert.deepEqual([...srv.rows.values()].filter((r) => !r.deleted).map((r) => r.kind), ['account'], 'nada foi recriado no servidor');
  const rejected = plain(app.rejected).map((r) => [r.kind, r.id, r.error]);
  assert.deepEqual(rejected, plain([{ id: 'r1', kind: 'recurrence', error: 'foi excluído em outro aparelho' },
    ...extra.map((t) => ({ id: t.id, kind: 'transaction', error: 'recurrence_id não existe' }))]).map((r) => [r.kind, r.id, r.error]));
  const n = srv.ops.length;
  await settle();
  assert.equal(srv.ops.length, n, 'sem laço: nada é reenviado depois');
});

test('#29 erro de sincronização que não é falta de rede (500) não estende: a cópia pode estar atrás do servidor', async () => {
  const was = await twoDevices(true, 'following');
  srv.handle = () => ({ http: 500, error: 'erro interno' });
  online = true;
  await A.init({ id: 'u1', email: 'a@x.com' });
  await settle();
  assert.match(app.status.error, /erro interno/);
  assert.equal(occ('r1').filter((t) => t.date > was.genOld).length, 0, 'nada gerado além do horizonte antigo');
  assert.equal(await db.pending(), 0, 'nada na fila');
});

test('#29 um aparelho só: criar, encerrar e reabrir a regra seguem valendo com a proteção do servidor', async () => {
  srv = fakeServer(true);
  online = true;
  await A.init({ id: 'u1', email: 'a@x.com' });
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  await A.createRecurrence({ ...RULE });
  await settle();
  const rec = app.recurrences[0];
  assert.equal(rec.generated_until, horizon(todayISO()));
  assert.equal(srv.live('transaction').length, occ(rec.id).length);

  const cut = occ(rec.id).find((t) => t.date > todayISO());
  await A.deleteRecurring(cut, 'following');
  await settle();
  assert.equal(srv.live('recurrence')[0].end_date, addDays(cut.date, -1));

  const { id, ...data } = rule(rec.id);
  await sync.save('recurrence', id, { ...data, end_date: null }); // aparelho em dia tira a data final (issue #33)
  await settle();
  assert.equal(srv.live('recurrence')[0].end_date, null, 'edição de quem está em dia não é barrada');
  assert.deepEqual(plain(app.rejected), []);
  assert.deepEqual(plain(app.transactions), srv.live('transaction'));
  noDuplicates();
});

// ---------- issue #26: conflito por base_rev, visto pelo app ----------

// B (este app) parou há 2 meses sem ninguém ter encerrado nada; A, no servidor, muda `over` na regra r1. B abre SEM rede.
async function ruleEditedElsewhere(over) {
  const was = await twoDevices(true, 'none');
  const { id, ...r1 } = was.recs[0];
  srv.put('recurrence', 'r1', { ...r1, ...over });
  await A.init({ id: 'u1', email: 'a@x.com' });
  await settle(); // offline: o app estende com a cópia que tem
  assert.ok(occ('r1').some((t) => t.date > was.genOld), 'offline o app segue estendendo');
  return was;
}

test('#26 repetição editada num aparelho e estendida automaticamente em outro: a edição fica, sem aviso e sem duplicar', async () => {
  await ruleEditedElsewhere({ description: 'Aluguel novo', amount_cents: 20000 });
  online = true;
  await settle();
  assert.equal(await db.pending(), 0);
  assert.deepEqual(plain(app.rejected), [], 'extensão automática não vira aviso');
  const r1 = srv.live('recurrence')[0];
  assert.deepEqual([r1.description, r1.amount_cents], ['Aluguel novo', 20000], 'a extensão da cópia antiga não sobrescreveu a regra');
  assert.equal(r1.generated_until, horizon(todayISO()), 'e a extensão foi refeita sobre a regra atual');
  assert.deepEqual(plain(app.recurrences), srv.live('recurrence'));
  assert.deepEqual(plain(app.transactions), srv.live('transaction'));
  noDuplicates();
  const n = srv.ops.length;
  await settle();
  assert.equal(srv.ops.length, n, 'sem laço: nada é reenviado depois');
});

test('#26 repetição editada nos dois aparelhos: aviso com as duas saídas; não sai dos saldos nem para de estender', async () => {
  const was = await ruleEditedElsewhere({ description: 'de A' });
  const { id, ...mine } = rule('r1');
  await sync.save('recurrence', 'r1', { ...mine, amount_cents: 777 }); // o usuário edita a regra em B, offline
  online = true;
  await settle();
  assert.equal(await db.pending(), 0);
  assert.deepEqual([srv.live('recurrence')[0].description, srv.live('recurrence')[0].amount_cents], ['de A', was.recs[0].amount_cents], 'a edição de A não foi sobrescrita');
  assert.deepEqual(app.rejected.map((r) => [r.kind, r.id, r.action, r.conflict, r.data.amount_cents]), [['recurrence', 'r1', 'upsert', true, 777]]);
  assert.equal(app.rejectedIds.size, 0, 'conflito não tira o item dos saldos: a cópia local é a do servidor');
  assert.equal(app.status.rejected, 1, 'mas conta no aviso da barra de status');
  assert.deepEqual([rule('r1').description, rule('r1').generated_until], ['de A', horizon(todayISO())], 'e a repetição segue sendo estendida');

  await A.keepMine(0); // "Usar a minha"
  assert.deepEqual(plain(app.rejected), []);
  await settle();
  assert.deepEqual([srv.live('recurrence')[0].description, srv.live('recurrence')[0].amount_cents], ['Aluguel', 777], 'vale a versão deste aparelho, inteira');
  assert.deepEqual(plain(app.rejected), []);
  assert.deepEqual(plain(app.recurrences), srv.live('recurrence'));
  noDuplicates();
});

test('#26 lançamento: excluir aqui × editar lá volta para a lista; "Excluir" (usar a minha) exclui de vez; "Deixar como está" mantém', async () => {
  srv = fakeServer(true);
  online = true;
  await A.init({ id: 'u1', email: 'a@x.com' });
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  for (const d of ['um', 'dois']) await A.saveTx(null, { kind: 'expense', description: d, amount_cents: 1000, date: todayISO(), account_id: 'acc' });
  await settle();
  online = false;
  for (const t of [...app.transactions]) {
    await A.deleteTx(t); // offline
    const { id, ...data } = t;
    srv.put('transaction', id, { ...data, amount_cents: 5000 }); // o outro aparelho editou
  }
  online = true;
  await settle();
  assert.deepEqual(plain(app.transactions).map((t) => t.amount_cents), [5000, 5000], 'os dois voltaram, com a edição do outro aparelho');
  assert.deepEqual(app.rejected.map((r) => [r.action, r.conflict]), [['delete', true], ['delete', true]]);
  const [keep, drop] = app.rejected.map((r) => r.id);
  await A.dismissRejected(0); // "Deixar como está"
  await A.keepMine(0); // "Excluir"
  await settle();
  assert.deepEqual(plain(app.rejected), []);
  assert.deepEqual(srv.live('transaction').map((t) => t.id), [keep]);
  assert.deepEqual(app.transactions.map((t) => t.id), [keep]);
  assert.equal(srv.rows.get('transaction/' + drop).deleted, true);
});

test('endRecurrence: saem só as pendentes de hoje em diante; atrasadas e efetivadas ficam; grava end_date e nada mais é gerado', async () => {
  const today = todayISO();
  const r = await seed();
  const all = occ(r.id);
  const late = all.filter((t) => t.date < today);
  const future = all.filter((t) => t.date >= today);
  assert.ok(late.length > 1 && future.length > 1);
  await A.setPaid(late[0], true);
  await A.setPaid(future[1], true); // pago adiantado: também fica
  await A.endRecurrence(r.id);

  const left = occ(r.id);
  assert.deepEqual(left.map((t) => t.id), [...late.map((t) => t.id), future[1].id]);
  assert.deepEqual(left.filter((t) => t.status === 'pending').map((t) => t.id), late.slice(1).map((t) => t.id), 'atrasadas continuam pendentes');
  assert.deepEqual([rule(r.id).end_date, rule(r.id).active], [addDays(today, -1), false]);
  await A.extendRecurrences();
  assert.deepEqual(occ(r.id).map((t) => t.id), left.map((t) => t.id), 'estender não gera nada');

  // mesmo se outro aparelho reativar a regra, a data final segura: nada de hoje em diante
  const { id, ...d } = rule(r.id);
  await db.save('recurrence', id, { ...d, active: true, generated_until: null });
  await A.reload();
  await A.extendRecurrences();
  assert.ok(occ(r.id).every((t) => t.date < today || t.id === future[1].id));

  // regra que ainda não começou: a data final não pode ficar antes do início (o servidor recusaria)
  const start = addDays(today, 10);
  const f = await seed({ start_date: start });
  await A.endRecurrence(f.id);
  assert.equal(occ(f.id).length, 0);
  assert.deepEqual([rule(f.id).end_date, rule(f.id).active], [start, false]);
  await A.extendRecurrences();
  assert.equal(occ(f.id).length, 0);

  // já encerrada: não grava de novo; data final que já existia não é adiada
  const q = await db.pending();
  await A.endRecurrence(f.id);
  assert.equal(await db.pending(), q);
  const old = addDays(today, -90);
  const g = await seed({ end_date: old });
  await A.endRecurrence(g.id);
  assert.deepEqual([rule(g.id).end_date, rule(g.id).active], [old, false]);
});

test('editRule: muda só as pendentes a partir da data; anteriores e efetivadas intactas; mesmos ids, notas e datas', async () => {
  const today = todayISO();
  const r = await seed();
  const all = occ(r.id);
  const i = all.findIndex((t) => t.date >= today);
  const [first, paid, noted] = [all[i], all[i + 1], all[i + 2]];
  await A.setPaid(paid, true);
  await A.saveTx(noted.id, { notes: 'nota', description: 'Especial' });
  const snap = () => app.transactions.filter((t) => t.recurrence_id).map((t) => [t.id, t.date]).sort();
  const before = snap();
  await A.editRule(r.id, first.date, { description: 'Aluguel', amount_cents: 20000, account_id: r.account_id, category_id: null });

  const nr = app.recurrences.find((x) => x.id !== r.id);
  assert.ok(nr, 'há atrasadas antes da data: a regra é dividida');
  assert.deepEqual([nr.amount_cents, rule(r.id).amount_cents, rule(r.id).end_date], [20000, 10000, addDays(first.date, -1)]);
  assert.deepEqual(snap(), before, 'mesmos ids e datas: nada duplica nem some');
  const get = (id) => app.transactions.find((t) => t.id === id);
  for (const t of all) {
    const now = get(t.id);
    const changed = t.date >= first.date && t.id !== paid.id;
    assert.deepEqual([now.amount_cents, now.recurrence_id], changed ? [20000, nr.id] : [10000, r.id], t.date);
  }
  assert.deepEqual([get(noted.id).notes, get(noted.id).description], ['nota', 'Especial'], 'nota e edição individual preservadas');
  await A.extendRecurrences();
  assert.deepEqual(snap(), before, 'estender não regera nada');

  // sem pendente antes da data: não divide (a regra muda e segue com o histórico)
  const s = await seed({ start_date: addDays(today, 3) });
  const mine = occ(s.id);
  await A.editRule(s.id, mine[0].date, { description: 'Novo nome', amount_cents: s.amount_cents, account_id: s.account_id, category_id: null });
  assert.equal(app.recurrences.length, 3);
  assert.equal(rule(s.id).description, 'Novo nome');
  assert.ok(occ(s.id).every((t) => t.description === 'Novo nome'));
  assert.deepEqual(occ(s.id).map((t) => t.id), mine.map((t) => t.id));

  // nada mudou: não grava; valor inválido: recusa
  const q = await db.pending();
  await A.editRule(s.id, mine[0].date, { description: 'Novo nome', amount_cents: s.amount_cents, account_id: s.account_id, category_id: null });
  assert.equal(await db.pending(), q);
  await assert.rejects(A.editRule(s.id, mine[0].date, { amount_cents: 0 }), /Valor inválido/);
});

// ---------- issue #33: mudar dia/ritmo/data final e "Repetir de novo" (relógio controlado) ----------

const NOW = new Date(2026, 10, 27, 12); // 27/11/2026: horizonte em 27/11/2027
const clock = (t) => t.mock.timers.enable({ apis: ['Date'], now: NOW });
const H = '2027-11-27';
const monthly = (over = {}) => seed({ start_date: '2026-08-05', ...over }); // 05/08..05/11 atrasadas; 05/12/2026..05/11/2027 futuras
const tx = (rid, date) => occ(rid).find((t) => t.date === date);
const dates = (rid, status) => occ(rid).filter((t) => !status || t.status === status).map((t) => t.date);
const expected = (r, from, to = H) => occurrences({ frequency: r.frequency, interval_n: r.interval_n, start_date: r.start_date, end_date: r.end_date }, from, to);
const other = (...ids) => app.recurrences.find((r) => !ids.includes(r.id));

// Servidor de mentira: reaplica a fila na ordem e falha no que o servidor recusaria (validate.go e sync.go).
async function assertServerAccepts() {
  const live = new Map();
  const dead = new Set();
  for (const o of await db.nextOps(100000)) {
    const key = `${o.kind}/${o.id}`;
    if (o.action === 'delete') { live.delete(key); dead.add(key); continue; }
    assert.ok(!dead.has(key), `${key}: gravado depois de excluído`);
    const d = o.data;
    if (o.kind === 'recurrence') {
      assert.ok(['daily', 'weekly', 'monthly', 'yearly'].includes(d.frequency) && Number.isInteger(d.interval_n) && d.interval_n >= 1 && d.interval_n <= 1000, `${o.id}: ritmo inválido`);
      assert.ok(isValidISO(d.start_date) && (d.end_date == null || (isValidISO(d.end_date) && d.end_date >= d.start_date)), `${o.id}: data final ${d.end_date} antes do início ${d.start_date}`);
    }
    if (o.kind === 'transaction' && d.recurrence_id) {
      assert.ok(live.get(key)?.recurrence_id === d.recurrence_id || live.has(`recurrence/${d.recurrence_id}`), `${o.id}: a regra tem de chegar antes`);
      for (const [k, x] of live) assert.ok(k === key || !k.startsWith('transaction/') || x.recurrence_id !== d.recurrence_id || x.date !== d.date, `${d.date} duplicada na regra ${d.recurrence_id}`);
    }
    live.set(key, d);
  }
}

// Vale depois de qualquer ação: estender 2x não muda nada; com o relógio adiantado só nasce o que o ritmo de uma
// regra ativa pede, depois do horizonte antigo; nenhuma data repetida por regra; o servidor aceitaria tudo.
async function assertStable(t) {
  const snap = () => app.transactions.map((x) => `${x.recurrence_id}|${x.date}|${x.id}`).sort();
  const before = snap();
  const q = await db.pending();
  await A.extendRecurrences();
  await A.extendRecurrences();
  assert.deepEqual(snap(), before, 'estender não muda nada');
  assert.equal(await db.pending(), q, 'nem regrava regra');
  const ids = new Set(app.transactions.map((x) => x.id));
  t.mock.timers.setTime(+new Date(2027, 0, 20, 12));
  await A.extendRecurrences();
  await A.extendRecurrences();
  for (const x of app.transactions.filter((y) => !ids.has(y.id))) {
    const r = rule(x.recurrence_id);
    assert.ok(x.date > H && r.active && occurrences(r, x.date, x.date).length === 1, `${x.date} não deveria nascer na regra ${r.id}`);
  }
  for (const r of app.recurrences) assert.equal(new Set(dates(r.id)).size, dates(r.id).length, `data repetida na regra ${r.id}`);
  await assertServerAccepts();
  t.mock.timers.setTime(+NOW);
}

test('#33 dia 5 → dia 10 a partir da próxima: antiga termina na véspera, atrasadas e efetivada ficam, nota é contada', async (t) => {
  clock(t);
  const r = await monthly();
  await A.setPaid(tx(r.id, '2026-08-05'), true);
  await A.saveTx(tx(r.id, '2027-02-05').id, { notes: 'reajuste' });
  await A.saveTx(tx(r.id, '2027-03-05').id, { amount_cents: 12345 }); // mudada à mão
  const kept = occ(r.id).filter((x) => x.date < '2026-12-05');
  const ch = { start_date: '2026-12-10', amount_cents: 20000 };
  assert.deepEqual(A.scheduleImpact(r.id, '2026-12-05', ch), { rhythm: true, gone: 12, edited: 2, paid: 0, similar: null });
  await A.editRule(r.id, '2026-12-05', ch);

  const nr = other(r.id);
  assert.deepEqual(occ(r.id), kept, 'efetivada e atrasadas iguais (mesmos ids e campos)');
  assert.deepEqual([rule(r.id).end_date, rule(r.id).active, rule(r.id).amount_cents], ['2026-12-04', true, 10000]);
  assert.deepEqual([nr.start_date, nr.frequency, nr.interval_n, nr.end_date, nr.amount_cents, nr.description, nr.account_id], ['2026-12-10', 'monthly', 1, null, 20000, 'Aluguel', r.account_id]);
  assert.deepEqual(dates(nr.id), expected(nr, '2026-12-10'));
  assert.equal(dates(nr.id).length, 12);
  assert.ok(occ(nr.id).every((x) => x.status === 'pending' && x.amount_cents === 20000 && !x.notes));
  await assertRuleBeforeOccurrences();
  await assertStable(t);
});

test('#33 mensal → semanal a partir do meio e de data que não é ocorrência', async (t) => {
  clock(t);
  const r = await monthly();
  await A.editRule(r.id, '2027-03-05', { frequency: 'weekly' }); // sem data nova: a base é a data escolhida
  const w = other(r.id);
  assert.deepEqual(dates(r.id), expected(r, '2026-08-05', '2027-03-04'), 'as pendentes antes da data ficam');
  assert.equal(rule(r.id).end_date, '2027-03-04');
  assert.deepEqual([w.frequency, w.start_date], ['weekly', '2027-03-05']);
  assert.deepEqual(dates(w.id), expected(w, '2027-03-05'));

  await A.editRule(w.id, '2027-06-01', { frequency: 'monthly', interval_n: 1, start_date: '2027-06-01' }); // 01/06 não é sexta
  const m = other(r.id, w.id);
  assert.equal(rule(w.id).end_date, '2027-05-31');
  assert.deepEqual(dates(w.id), expected(w, '2027-03-05', '2027-05-31'));
  assert.deepEqual(dates(m.id), expected(m, '2027-06-01'));
  assert.deepEqual(dates(m.id).slice(0, 2), ['2027-06-01', '2027-07-01']);
  await assertStable(t);
});

test('#33 dia mais cedo (5 → 1): corta na data nova, sem lançamento dobrado no mês', async (t) => {
  clock(t);
  const r = await monthly();
  await A.editRule(r.id, '2026-12-05', { start_date: '2026-12-01' });
  const nr = other(r.id);
  assert.equal(rule(r.id).end_date, '2026-11-30');
  assert.deepEqual(dates(r.id), ['2026-08-05', '2026-09-05', '2026-10-05', '2026-11-05']);
  assert.deepEqual(dates(nr.id), expected(nr, '2026-12-01'));
  // a metade antiga aparece como encerrada: "Repetir de novo" nela dobraria o aluguel
  await assert.rejects(A.repeatAgain(r.id, '2026-12-05'), /parecida/);
  await assertStable(t);
});

test('#33 intervalo 1 → 2: efetivada adiantada fica na regra antiga e a data dela não nasce de novo', async (t) => {
  clock(t);
  const r = await monthly();
  await A.setPaid(tx(r.id, '2027-02-05'), true);
  const paid = tx(r.id, '2027-02-05');
  await A.editRule(r.id, '2026-12-05', { interval_n: 2, start_date: '2026-12-05' });
  const nr = other(r.id);
  assert.equal(nr.interval_n, 2);
  assert.deepEqual(tx(r.id, '2027-02-05'), paid);
  assert.deepEqual(dates(nr.id), ['2026-12-05', '2027-04-05', '2027-06-05', '2027-08-05', '2027-10-05']);
  assert.deepEqual(dates(r.id), ['2026-08-05', '2026-09-05', '2026-10-05', '2026-11-05', '2027-02-05']);
  await assertStable(t);
});

test('#33 a partir da primeira: sem nada para guardar a regra muda no lugar; com efetivada a antiga encerra', async (t) => {
  clock(t);
  const r = await seed({ start_date: '2026-12-05' });
  await A.editRule(r.id, '2026-12-05', { start_date: '2026-12-10' });
  assert.equal(app.recurrences.length, 1, 'nenhuma regra vazia sobra');
  assert.deepEqual([rule(r.id).start_date, rule(r.id).end_date, rule(r.id).active], ['2026-12-10', null, true]);
  assert.deepEqual(dates(r.id), expected(rule(r.id), '2026-12-10'));

  const s = await seed({ start_date: '2026-12-05' });
  await A.setPaid(tx(s.id, '2026-12-05'), true); // paga adiantado
  await A.editRule(s.id, '2026-12-05', { frequency: 'weekly' });
  const w = other(r.id, s.id);
  assert.deepEqual([rule(s.id).end_date, rule(s.id).active], ['2026-12-05', false], 'data final nunca antes do início');
  assert.deepEqual(dates(s.id), ['2026-12-05']);
  assert.deepEqual(dates(w.id), expected(w, '2026-12-12'), '05/12 já existe (efetivada): não nasce de novo');
  await assertStable(t);
});

test('#33 data final: definir, mudar e tirar, sem data duplicada nem sumida', async (t) => {
  clock(t);
  const r = await monthly();
  const all = dates(r.id);
  await A.saveTx(tx(r.id, '2027-05-05').id, { notes: 'última' });
  await A.setPaid(tx(r.id, '2027-06-05'), true); // paga adiantado, depois da data final que vem
  assert.deepEqual(A.scheduleImpact(r.id, '2026-12-05', { end_date: '2027-03-31' }), { rhythm: false, gone: 7, edited: 1, paid: 0, similar: null });
  await A.editRule(r.id, '2026-12-05', { end_date: '2027-03-31' });
  assert.equal(app.recurrences.length, 1, 'mudar só a data final não divide a regra');
  assert.equal(rule(r.id).end_date, '2027-03-31');
  assert.deepEqual(dates(r.id, 'pending'), all.filter((d) => d <= '2027-03-31'));
  assert.deepEqual(dates(r.id, 'paid'), ['2027-06-05']);
  await assertStable(t);

  const q = await db.pending();
  await A.editRule(r.id, '2026-12-05', { end_date: '2027-03-31' });
  assert.equal(await db.pending(), q, 'mesma data final: não grava');

  await A.editRule(r.id, '2026-12-05', { end_date: '2027-07-31' }); // mais longe: nascem as que faltam
  assert.deepEqual(dates(r.id), all.filter((d) => d <= '2027-07-31'));
  await assertStable(t);

  await A.editRule(r.id, '2026-12-05', { end_date: null, amount_cents: 15000 }); // tirar, junto com o valor
  const nr = other(r.id); // há atrasadas antes da data: o valor divide a regra, como já fazia
  assert.deepEqual([...dates(r.id), ...dates(nr.id)].sort(), all, 'todas as datas de volta, uma vez só');
  assert.deepEqual([rule(r.id).end_date, nr.end_date, nr.amount_cents], ['2026-12-04', null, 15000]);
  assert.deepEqual(dates(r.id, 'paid'), ['2027-06-05']);
  assert.ok(occ(nr.id).every((x) => x.amount_cents === 15000));
  await assertStable(t);

  await assert.rejects(A.editRule(nr.id, '2026-12-05', { end_date: '2026-11-20' }), /antes de hoje/);
  const f = await seed({ start_date: '2027-01-10' });
  await assert.rejects(A.editRule(f.id, '2027-01-10', { end_date: '2026-12-31' }), /data final/);
  await assert.rejects(A.editRule(f.id, '2027-01-10', { interval_n: 0 }), /intervalo/);
  await assert.rejects(A.editRule(f.id, '2027-01-10', { start_date: '2027-02-30' }), /Data inválida/);
  await assertStable(t);
});

test('#33 Repetir de novo: encerrada por endRecurrence, duas vezes seguidas, sem duplicar', async (t) => {
  clock(t);
  const r = await monthly();
  await A.setPaid(tx(r.id, '2026-08-05'), true);
  await A.endRecurrence(r.id);
  const old = rule(r.id);
  const left = occ(r.id);
  await A.repeatAgain(r.id, '2026-12-05');
  const b = other(r.id);
  assert.deepEqual(rule(r.id), old, 'a encerrada não é regravada');
  assert.deepEqual(occ(r.id), left, 'nem os lançamentos dela');
  assert.deepEqual([b.start_date, b.end_date, b.active, b.frequency, b.interval_n, b.amount_cents, b.description, b.kind, b.account_id, b.category_id],
    ['2026-12-05', null, true, 'monthly', 1, 10000, 'Aluguel', 'expense', r.account_id, null]);
  assert.deepEqual(dates(b.id), expected(b, '2026-12-05'));
  await assertRuleBeforeOccurrences();

  await assert.rejects(A.repeatAgain(r.id, '2026-12-05'), /parecida/); // toque dobrado: não cria outra
  await assert.rejects(A.repeatAgain(b.id, '2027-01-05'), /parecida/); // a própria ainda está valendo
  assert.equal(app.recurrences.length, 2);
  await assertStable(t);

  await A.endRecurrence(b.id);
  assert.equal(occ(b.id).length, 0);
  await A.repeatAgain(b.id, '2027-01-10');
  const c = other(r.id, b.id);
  assert.deepEqual(dates(c.id), expected(c, '2027-01-10'));
  await assert.rejects(A.repeatAgain(r.id, '2027-02-30'), /Data inválida/);
  await assertStable(t);
});

test('#33 Repetir de novo: acabou pela data final; data de recomeço que já tem lançamento não duplica', async (t) => {
  clock(t);
  const r = await seed({ start_date: '2026-03-05', end_date: '2026-09-30', interval_n: 2 });
  assert.deepEqual(dates(r.id), ['2026-03-05', '2026-05-05', '2026-07-05', '2026-09-05']);
  await A.saveTx(tx(r.id, '2026-09-05').id, { date: '2026-12-05' }); // atrasada adiada à mão para a data do recomeço
  const old = rule(r.id);
  await A.repeatAgain(r.id, '2026-12-05');
  const b = other(r.id);
  assert.deepEqual(rule(r.id), old);
  assert.deepEqual([b.start_date, b.end_date, b.interval_n], ['2026-12-05', null, 2]);
  assert.deepEqual(dates(b.id), expected(b, '2027-02-05'), '05/12 já tem lançamento na antiga: não nasce de novo');
  assert.deepEqual(dates(r.id), ['2026-03-05', '2026-05-05', '2026-07-05', '2026-12-05']);
  await assertStable(t);
});

// ---------- review do PR #35 ----------

const fieldErr = (field, re) => (e) => { assert.equal(e.field, field, e.message); assert.match(e.message, re); return true; };
const ruleOps = async (id) => (await db.nextOps(100000)).filter((o) => o.kind === 'recurrence' && o.id === id).length;

test('#33 B1: novo dia antes do "a partir de" com pendente no meio é recusado no campo; nada é gravado', async (t) => {
  clock(t);
  const r = await monthly();
  const q = await db.pending();
  const before = JSON.stringify(occ(r.id));
  // 1) novo dia 10/12 e "a partir de" 05/03/2027: dezembro ficaria com dois lançamentos e o valor novo valeria desde dezembro
  // 2) "a partir de" 05/12 e novo dia 01/09 (passado): as atrasadas de set/out/nov seriam trocadas
  // 3) o novo dia cai em cima de uma pendente anterior ao "a partir de"
  //    (passado com "a partir de" futuro: desde o re-review a recusa é a de "hoje em diante", que vem antes)
  for (const [from, start, re] of [['2027-03-05', '2026-12-10', /pendente/], ['2026-12-05', '2026-09-01', /hoje em diante/], ['2027-03-05', '2027-02-05', /pendente/]]) {
    const ch = { start_date: start, amount_cents: 99900 };
    assert.throws(() => A.scheduleImpact(r.id, from, ch), fieldErr('start', re));
    await assert.rejects(A.editRule(r.id, from, ch), fieldErr('start', re));
  }
  assert.equal(await db.pending(), q);
  assert.equal(JSON.stringify(occ(r.id)), before);
  assert.deepEqual([app.recurrences.length, rule(r.id).amount_cents, rule(r.id).end_date], [1, 10000, null]);

  // legítimo: dia 5 → dia 1 a partir de março (não há pendente entre 01/03 e 05/03); as anteriores, atrasadas inclusive, ficam
  const kept = occ(r.id).filter((x) => x.date < '2027-03-05');
  await A.editRule(r.id, '2027-03-05', { start_date: '2027-03-01', amount_cents: 99900 });
  const nr = other(r.id);
  assert.deepEqual(occ(r.id), kept);
  assert.deepEqual([rule(r.id).end_date, rule(r.id).amount_cents, nr.start_date, nr.amount_cents], ['2027-02-28', 10000, '2027-03-01', 99900]);
  assert.deepEqual(dates(nr.id), expected(nr, '2027-03-01'));
  await assertStable(t);
});

test('#33 B2: novo dia mais tarde numa data do ritmo atual vale (pula os meses); regra do dia 31 com 28/02', async (t) => {
  clock(t);
  const r = await monthly();
  const kept = occ(r.id).filter((x) => x.date < '2026-12-05');
  assert.deepEqual(A.scheduleImpact(r.id, '2026-12-05', { start_date: '2027-03-05' }), { rhythm: true, gone: 12, edited: 0, paid: 0, similar: null });
  await A.editRule(r.id, '2026-12-05', { start_date: '2027-03-05' });
  const nr = other(r.id);
  assert.deepEqual(occ(r.id), kept, 'atrasadas intactas; dezembro, janeiro e fevereiro saem');
  assert.equal(rule(r.id).end_date, '2026-12-04');
  assert.deepEqual(dates(nr.id), expected(nr, '2027-03-05'));
  assert.equal(dates(nr.id)[0], '2027-03-05');

  // a data que já é a próxima da repetição, no mesmo dia: não há o que mudar, e nada é gravado
  const q = await db.pending();
  assert.equal(A.scheduleImpact(nr.id, '2027-03-05', { start_date: '2027-03-05' }), null);
  await A.editRule(nr.id, '2027-03-05', { start_date: '2027-03-05' });
  assert.equal(await db.pending(), q);

  // dia 31: 28/02 é data do ritmo (31 encolhe), mas escolhê-la muda a sequência
  const s = await seed({ start_date: '2026-08-31' });
  await A.editRule(s.id, '2026-11-30', { start_date: '2027-02-28' });
  const ns = other(r.id, nr.id, s.id);
  assert.deepEqual(dates(s.id), ['2026-08-31', '2026-09-30', '2026-10-31']);
  assert.deepEqual(dates(ns.id).slice(0, 3), ['2027-02-28', '2027-03-28', '2027-04-28']);
  // mesmo quando 28/02 é também o "a partir de": o dia passa a ser 28 (antes voltava para 31 em março)
  const u = await seed({ start_date: '2026-08-31' });
  await A.editRule(u.id, '2027-02-28', { start_date: '2027-02-28' });
  const nu = other(r.id, nr.id, s.id, ns.id, u.id);
  assert.deepEqual([rule(u.id).end_date, dates(u.id).at(-1)], ['2027-02-27', '2027-01-31']);
  assert.deepEqual(dates(nu.id).slice(0, 3), ['2027-02-28', '2027-03-28', '2027-04-28']);
  await assertStable(t);
});

test('#33 novo dia vazio mantém o dia, mesmo com "a partir de" fora do ritmo; erros de data vão no campo', async (t) => {
  clock(t);
  const r = await monthly();
  await assert.rejects(A.editRule(r.id, '2027-03-10', { interval_n: 2, end_date: '2027-04-01' }), fieldErr('end', /data final/));
  await assert.rejects(A.editRule(r.id, '2026-12-05', { end_date: '2026-11-20' }), fieldErr('end', /antes de hoje/));
  await assert.rejects(A.editRule(r.id, '2026-12-05', { end_date: '2026-08-01' }), fieldErr('end', /antes de hoje/));
  await assert.rejects(A.editRule(r.id, '2026-12-05', { start_date: '2027-02-30' }), fieldErr('start', /Data inválida/));
  await A.editRule(r.id, '2027-03-10', { interval_n: 2 });
  const nr = other(r.id);
  assert.deepEqual([rule(r.id).end_date, dates(r.id).at(-1)], ['2027-03-09', '2027-03-05']);
  assert.deepEqual([nr.start_date, nr.interval_n], ['2027-04-05', 2]);
  assert.deepEqual(dates(nr.id), ['2027-04-05', '2027-06-05', '2027-08-05', '2027-10-05']);
  await assertStable(t);
});

test('#33 mudar no lugar com datas que coincidem (intervalo 1 → 2 → 1): exclusões vão antes dos novos na fila', async (t) => {
  clock(t);
  const r = await seed({ start_date: '2026-12-05' });
  await A.editRule(r.id, '2026-12-05', { interval_n: 2 });
  await A.editRule(r.id, '2026-12-05', { interval_n: 1 });
  assert.equal(app.recurrences.length, 1);
  assert.deepEqual(dates(r.id), expected(rule(r.id), '2026-12-05'));
  assert.equal(dates(r.id).length, 12);
  await assertServerAccepts();
  await assertStable(t);
});

test('#33 guardas: fim da antiga não passa da data final que já tinha; pendente na data final fica; data movida à mão conta; encerrada recusa', async (t) => {
  clock(t);
  const r = await monthly({ end_date: '2027-03-31' });
  await A.editRule(r.id, '2027-06-05', { frequency: 'weekly', end_date: null }); // "a partir de" depois da data final
  const w = other(r.id);
  assert.equal(rule(r.id).end_date, '2027-03-31', 'a antiga não ganha meses que nunca teve');
  assert.deepEqual(dates(r.id), expected(r, '2026-08-05', '2027-03-31'));
  assert.deepEqual(dates(w.id), expected(w, '2027-06-05'));
  await assertStable(t);

  const s = await monthly({ description: 'Internet' });
  await A.saveTx(tx(s.id, '2027-02-05').id, { date: '2027-02-07' }); // só a data, movida à mão
  assert.deepEqual(A.scheduleImpact(s.id, '2026-12-05', { end_date: '2027-03-05' }), { rhythm: false, gone: 8, edited: 0, paid: 0, similar: null });
  assert.deepEqual(A.scheduleImpact(s.id, '2026-12-05', { end_date: '2027-01-31' }), { rhythm: false, gone: 10, edited: 1, paid: 0, similar: null });
  await A.editRule(s.id, '2026-12-05', { end_date: '2027-03-05' });
  assert.equal(dates(s.id).at(-1), '2027-03-05', 'a pendente exatamente na data final fica');
  await assertStable(t);

  const e = await monthly({ description: 'Academia' });
  await A.endRecurrence(e.id);
  const past = await seed({ start_date: '2026-03-05', end_date: '2026-09-30', description: 'Curso' }); // ativa, mas a data final já passou
  const off = await monthly({ description: 'Seguro' });
  await A.deleteRecurring(tx(off.id, '2026-12-05'), 'all'); // desativada, sem data final
  assert.deepEqual([rule(off.id).active, rule(off.id).end_date], [false, null]);
  const q = await db.pending();
  for (const id of [e.id, off.id]) {
    for (const ch of [{ frequency: 'weekly' }, { end_date: '2027-12-31' }, { start_date: '2026-12-10' }]) {
      assert.throws(() => A.scheduleImpact(id, '2026-12-05', ch), /encerrada/);
      await assert.rejects(A.editRule(id, '2026-12-05', ch), /encerrada/);
    }
  }
  await assert.rejects(A.editRule(past.id, '2026-12-05', { end_date: null }), /encerrada/);
  assert.equal(await db.pending(), q);
});

test('#33 efetivada depois do corte: fica como está e é contada para o aviso quando o dia muda', async (t) => {
  clock(t);
  const r = await monthly();
  await A.setPaid(tx(r.id, '2026-08-05'), true); // antes do corte: não conta
  await A.setPaid(tx(r.id, '2027-02-05'), true); // paga adiantado
  const paid = tx(r.id, '2027-02-05');
  assert.deepEqual(A.scheduleImpact(r.id, '2026-12-05', { start_date: '2026-12-10' }), { rhythm: true, gone: 11, edited: 0, paid: 1, similar: null });
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { end_date: '2027-01-31' }).paid, 0, 'só a data final: nenhuma data nova nasce');
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { start_date: '2027-03-10' }).paid, 0, 'antes do começo da sequência nova: o mês não dobra');
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { interval_n: 2 }).paid, 0, 'na mesma data de uma nova: a nova não nasce');
  await A.editRule(r.id, '2026-12-05', { start_date: '2026-12-10' });
  const nr = other(r.id);
  assert.deepEqual(tx(r.id, '2027-02-05'), paid);
  assert.ok(dates(nr.id).includes('2027-02-10'), 'limitação conhecida: fevereiro fica com a efetivada e a nova');
  await assertStable(t);
});

test('#33 metade antiga de uma repetição dividida: tirar ou adiar a data final aponta a repetição parecida que continua', async (t) => {
  clock(t);
  const r = await monthly();
  await A.editRule(r.id, '2027-03-05', { frequency: 'weekly', amount_cents: 12000 });
  const w = other(r.id);
  assert.equal(rule(r.id).end_date, '2027-03-04');
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { end_date: null }).similar.id, w.id);
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { end_date: '2027-06-30' }).similar.id, w.id);
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { end_date: '2027-01-31' }).similar, null, 'encurtar não duplica nada');
  assert.equal(A.scheduleImpact(w.id, '2027-03-05', { end_date: '2027-06-30' }).similar, null, 'a nova não tinha data final');
  // a parecida precisa valer DEPOIS da data final atual desta (04/03/2027)
  await A.editRule(w.id, '2027-03-05', { end_date: '2027-03-31' });
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { end_date: '2027-03-20' }).similar.id, w.id);
  await A.endRecurrence(w.id);
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { end_date: null }).similar, null, 'a outra foi encerrada');
  await seed({ start_date: '2026-12-05', description: 'Outra coisa' });
  await seed({ start_date: '2026-12-05', end_date: '2027-03-04' }); // parecida, mas acaba junto: não vale depois da data final desta
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { end_date: null }).similar, null, 'outra descrição não é parecida');
});

test('#33 Repetir de novo: parecida (mesma descrição, tipo e conta) pede confirmação, mesmo com outro valor/categoria', async (t) => {
  clock(t);
  const r = await monthly();
  await A.editRule(r.id, '2026-12-05', { start_date: '2026-12-10', amount_cents: 12000, category_id: 'c1' }); // reajuste: dia e valor juntos
  const nr = other(r.id);
  assert.equal(A.repeatCheck(r.id, '2026-12-05').id, nr.id, 'a metade antiga encontra a nova, apesar do valor e da categoria');
  const q = await db.pending();
  const n = await ruleOps(r.id);
  await assert.rejects(A.repeatAgain(r.id, '2026-12-05'), /parecida/);
  assert.equal(await db.pending(), q, 'sem confirmação nada é gravado');
  await A.repeatAgain(r.id, '2026-12-05', true); // o usuário confirmou
  const b = other(r.id, nr.id);
  assert.deepEqual([b.start_date, b.amount_cents, b.end_date], ['2026-12-05', 10000, null]);
  assert.deepEqual(dates(b.id), expected(b, '2026-12-05'));
  assert.equal(await ruleOps(r.id), n, 'a encerrada não volta para a fila');
  await assertStable(t);

  // não é parecida: outra descrição, outro tipo ou outra conta
  await A.saveAccount(null, { name: 'Outra', type: 'checking', initial_balance_cents: 0 });
  const acc2 = app.accounts.find((a) => a.name === 'Outra').id;
  for (const over of [{ description: 'Condomínio' }, { kind: 'income' }, { account_id: acc2 }]) {
    const x = await seed({ start_date: '2026-12-05', account_id: r.account_id, ...over }); // a conta explícita: com duas, a ordem delas não é fixa
    await A.endRecurrence(x.id);
    assert.equal(A.repeatCheck(x.id, '2026-12-05'), null, JSON.stringify(over));
  }
  // parecida só enquanto vale na data do recomeço
  const y = await seed({ start_date: '2026-12-05', description: 'Luz', end_date: '2027-01-31' });
  const z = await seed({ start_date: '2026-12-05', description: 'Luz' });
  await A.endRecurrence(z.id);
  assert.equal(A.repeatCheck(z.id, '2027-01-31').id, y.id, 'vale até a data final, inclusive');
  assert.equal(A.repeatCheck(z.id, '2027-02-01'), null);
});

test('#33 Repetir de novo: recusa conta arquivada e recomeço antes de hoje, com o erro no campo', async (t) => {
  clock(t);
  const r = await monthly();
  await A.endRecurrence(r.id);
  const q = await db.pending();
  await assert.rejects(A.repeatAgain(r.id, '2026-11-26'), fieldErr('again', /hoje/));
  await assert.rejects(A.repeatAgain(r.id, '1990-01-01'), fieldErr('again', /hoje/));
  await assert.rejects(A.repeatAgain(r.id, '2027-02-30'), fieldErr('again', /Data inválida/));
  assert.throws(() => A.repeatCheck(r.id, '2026-11-26'), fieldErr('again', /hoje/));
  assert.equal(await db.pending(), q);
  const acc = app.accounts[0];
  await A.saveAccount(acc.id, { ...acc, archived: true });
  const q2 = await db.pending();
  await assert.rejects(A.repeatAgain(r.id, '2026-12-05'), /arquivada.*Contas/);
  await assert.rejects(A.repeatAgain(r.id, '2026-12-05', true), /arquivada/, 'confirmar não passa por cima');
  assert.equal(await db.pending(), q2);
  await A.saveAccount(acc.id, { ...acc, archived: false });
  await A.repeatAgain(r.id, '2026-11-27'); // hoje vale
  assert.equal(other(r.id).start_date, '2026-11-27');
  await assertStable(t);
});

// ---------- re-review do PR #35 ----------

test('#33 B3: novo dia antes do início da metade nova de uma repetição dividida é recusado, apontando a outra metade', async (t) => {
  clock(t);
  const r = await monthly();
  await A.editRule(r.id, '2027-03-05', { start_date: '2027-03-10' }); // etapa 1: antiga até 04/03 (pendentes 05/12, 05/01, 05/02), nova desde 10/03
  const nr = other(r.id);
  assert.deepEqual([rule(r.id).end_date, nr.start_date, dates(r.id).slice(-3)], ['2027-03-04', '2027-03-10', ['2026-12-05', '2027-01-05', '2027-02-05']]);
  const q = await db.pending();
  const before = JSON.stringify(app.transactions);
  // etapa 2, na nova: 10/12 dobraria dezembro, janeiro e fevereiro; 05/12 poria duas pendentes na mesma data.
  // O último par é o mesmo defeito por outro caminho: "a partir de" antes do início da nova, com o novo dia depois dele.
  for (const [from, start] of [['2027-03-10', '2026-12-10'], ['2027-03-10', '2026-12-05'], ['2026-12-05', '2026-12-10']]) {
    assert.throws(() => A.scheduleImpact(nr.id, from, { start_date: start }), fieldErr('start', /repetição que vai até 04\/03\/2027/), `${from} ${start}`);
    await assert.rejects(A.editRule(nr.id, from, { start_date: start, amount_cents: 99900 }), fieldErr('start', /repetição que vai até 04\/03\/2027/));
  }
  assert.equal(await db.pending(), q, 'nada é gravado');
  assert.equal(JSON.stringify(app.transactions), before);
  assert.deepEqual([app.recurrences.length, rule(nr.id).start_date, rule(nr.id).amount_cents], [2, '2027-03-10', 10000]);

  // legítimo: adiantar a nova para 06/03 (a antiga não tem pendente de 06/03 a 10/03)
  await A.editRule(nr.id, '2027-03-10', { start_date: '2027-03-06' });
  assert.deepEqual([app.recurrences.length, rule(nr.id).start_date, dates(nr.id)[0]], [2, '2027-03-06', '2027-03-06']);
  assert.throws(() => A.scheduleImpact(nr.id, '2027-03-06', { start_date: '2026-12-10' }), fieldErr('start', /vai até 04\/03\/2027/), 'e continua recusando depois disso');
  await assertStable(t);

  // não travam: outra de mesmo nome SEM data final (são duas contas de verdade), outra descrição com data final,
  // e parecida com data final cujo pendente cai no próprio início desta (fora do intervalo)
  const a = await seed({ start_date: '2027-01-05', description: 'Internet' });
  await seed({ start_date: '2026-12-20', description: 'Internet' });
  await seed({ start_date: '2026-12-20', description: 'Telefone', end_date: '2027-06-30' });
  await seed({ start_date: '2027-01-05', description: 'Internet', end_date: '2027-06-30' });
  await seed({ start_date: '2027-01-15', description: 'Internet', end_date: '2027-06-30' }); // pendente em 15/01, data que a nova sequência também tem
  await A.editRule(a.id, '2027-01-05', { start_date: '2026-12-15' });
  assert.equal(rule(a.id).start_date, '2026-12-15');
  assert.deepEqual(dates(a.id), expected(rule(a.id), '2026-12-15'), 'pendentes de outra repetição não ocupam data');
  await assertStable(t);

  // a outra metade só tem EFETIVADAS antes do início da nova: não trava, e elas entram no aviso
  const p = await seed({ start_date: '2026-12-05', description: 'Gás' });
  for (const d of ['2026-12-05', '2027-01-05', '2027-02-05']) await A.setPaid(tx(p.id, d), true);
  await A.editRule(p.id, '2027-03-05', { start_date: '2027-03-10' });
  const np = app.recurrences.find((x) => x.description === 'Gás' && x.id !== p.id);
  assert.deepEqual([rule(p.id).end_date, dates(p.id), np.start_date], ['2027-03-04', ['2026-12-05', '2027-01-05', '2027-02-05'], '2027-03-10']);
  assert.deepEqual(A.scheduleImpact(np.id, '2027-03-10', { start_date: '2026-12-10' }), { rhythm: true, gone: 9, edited: 0, paid: 2, similar: null }); // 05/12 fica antes do começo da sequência nova: não conta
});

test('#33 efetivada adiantada que ficou numa repetição parecida já encerrada: a data não nasce de novo e conta no aviso', async (t) => {
  clock(t);
  const r = await seed({ start_date: '2026-12-05' });
  await A.setPaid(tx(r.id, '2027-11-05'), true); // paga adiantado
  const paid = tx(r.id, '2027-11-05');
  assert.equal(A.scheduleImpact(r.id, '2026-12-05', { interval_n: 2 }).paid, 1);
  await A.editRule(r.id, '2026-12-05', { interval_n: 2 }); // a original encerra e guarda a efetivada
  const b = other(r.id);
  assert.deepEqual([rule(r.id).active, dates(r.id), dates(b.id).at(-1)], [false, ['2027-11-05'], '2027-10-05']);
  // na nova, de volta a "todo mês" a partir de 05/10/2027: 05/11/2027 já tem a efetivada
  assert.deepEqual(A.scheduleImpact(b.id, '2027-10-05', { interval_n: 1 }), { rhythm: true, gone: 1, edited: 0, paid: 0, similar: null });
  assert.equal(A.scheduleImpact(b.id, '2027-10-05', { frequency: 'weekly', interval_n: 1 }).paid, 1, 'fora das datas novas: entra no aviso');
  await A.editRule(b.id, '2027-10-05', { interval_n: 1 });
  const m = other(r.id, b.id);
  assert.deepEqual(dates(m.id), ['2027-10-05'], '05/11/2027 não nasce pendente ao lado da efetivada');
  assert.deepEqual(app.transactions.filter((x) => x.date === '2027-11-05'), [paid]);
  await assertStable(t);

  // o mesmo ao alongar a data final: a efetivada ficou na metade antiga de um "esta e as próximas"
  const s = await seed({ start_date: '2026-12-05', description: 'Internet' });
  await A.setPaid(tx(s.id, '2027-11-05'), true);
  await A.editRecurring(tx(s.id, '2027-01-05'), 'following', { amount_cents: 15000 });
  const n = app.recurrences.find((x) => x.description === 'Internet' && x.id !== s.id);
  await A.editRule(n.id, '2027-01-05', { end_date: '2027-08-31' });
  await A.editRule(n.id, '2027-01-05', { end_date: null });
  assert.deepEqual(dates(n.id).slice(-2), ['2027-09-05', '2027-10-05'], '05/11/2027 segue só com a efetivada');
  assert.deepEqual(dates(s.id), ['2026-12-05', '2027-11-05']);
  await assertStable(t);

  // encerrada sem data final (todas as pendentes excluídas) com uma efetivada adiantada: a data dela também está ocupada
  const g = await seed({ start_date: '2026-12-05', description: 'Gás' });
  await A.setPaid(tx(g.id, '2027-01-05'), true);
  await A.deleteRecurring(tx(g.id, '2026-12-05'), 'all');
  assert.deepEqual([rule(g.id).active, rule(g.id).end_date, dates(g.id)], [false, null, ['2027-01-05']]);
  const h = await seed({ start_date: '2026-12-10', description: 'Gás' });
  await A.editRule(h.id, '2026-12-10', { start_date: '2026-12-05' });
  assert.deepEqual(dates(h.id).slice(0, 2), ['2026-12-05', '2027-02-05']);
  // já a efetivada de outra de mesmo nome que segue valendo sem data final (duas contas de verdade) não ocupa nada
  const i = await seed({ start_date: '2026-12-05', description: 'Água' });
  const j = await seed({ start_date: '2026-12-05', description: 'Água' });
  await A.setPaid(tx(i.id, '2027-02-05'), true);
  await A.editRule(j.id, '2026-12-05', { interval_n: 2 });
  assert.deepEqual(dates(j.id).slice(0, 2), ['2026-12-05', '2027-02-05']);
  await assertStable(t);
});

test('#33 novo dia no passado: recusado no campo quando o "a partir de" é de hoje em diante; a partir de uma atrasada, nunca antes dela', async (t) => {
  clock(t);
  const d = await seed({ start_date: '2026-11-27', frequency: 'daily', description: 'Café' }); // diária criada hoje
  const r = await monthly();
  const q = await db.pending();
  for (const start of ['2026-11-26', '2026-01-01', '1990-01-01', '1900-01-01']) {
    assert.throws(() => A.scheduleImpact(d.id, '2026-11-27', { start_date: start }), fieldErr('start', /hoje em diante/), start);
    await assert.rejects(A.editRule(d.id, '2026-11-27', { start_date: start }), fieldErr('start', /hoje em diante/));
  }
  // "a partir de" numa atrasada (05/09): o novo dia não pode ser antes dela; nem antes do início, com um "a partir de" bem antigo
  await assert.rejects(A.editRule(r.id, '2026-09-05', { start_date: '2026-09-01' }), fieldErr('start', /05\/09\/2026 em diante/));
  await assert.rejects(A.editRule(r.id, '1990-01-01', { start_date: '1990-06-01', frequency: 'daily' }), fieldErr('start', /05\/08\/2026 em diante/));
  assert.equal(await db.pending(), q, 'nada é gravado');
  // legítimos: hoje; e, a partir de uma atrasada, um dia depois dela (ainda no passado)
  await A.editRule(d.id, '2026-11-27', { start_date: '2026-11-27', interval_n: 2 });
  assert.deepEqual(dates(d.id).slice(0, 2), ['2026-11-27', '2026-11-29']);
  await A.editRule(r.id, '2026-10-05', { start_date: '2026-10-10' });
  const nr = other(d.id, r.id);
  assert.deepEqual([dates(r.id), dates(nr.id).slice(0, 2)], [['2026-08-05', '2026-09-05'], ['2026-10-10', '2026-11-10']]);
  await assertStable(t);
});

test('#33 mutações do re-review: efetivada no meio não trava; termina hoje ainda é editável; data final hoje vale; ritmo sem mexer na data final não pergunta', async (t) => {
  clock(t);
  // efetivada (e só ela) entre o novo dia e o "a partir de": passa, e conta no aviso
  const r = await monthly();
  await A.setPaid(tx(r.id, '2026-12-05'), true);
  assert.deepEqual(A.scheduleImpact(r.id, '2027-01-05', { start_date: '2026-12-01' }), { rhythm: true, gone: 11, edited: 0, paid: 1, similar: null });
  await A.editRule(r.id, '2027-01-05', { start_date: '2026-12-01' });
  const nr = other(r.id);
  assert.deepEqual([dates(r.id, 'paid'), dates(nr.id).slice(0, 2)], [['2026-12-05'], ['2026-12-01', '2027-01-01']]);
  await assertStable(t);

  // termina hoje: ainda não está encerrada
  const e = await monthly({ description: 'Curso', end_date: '2026-11-27' });
  await A.editRule(e.id, '2026-12-05', { end_date: '2027-01-31' });
  assert.deepEqual([rule(e.id).end_date, dates(e.id).slice(-2)], ['2027-01-31', ['2026-12-05', '2027-01-05']]);

  // data final nova = hoje: aceita (saem as de amanhã em diante)
  const f = await monthly({ description: 'Seguro' });
  await A.editRule(f.id, '2026-12-05', { end_date: '2026-11-27' });
  assert.deepEqual([rule(f.id).end_date, dates(f.id)], ['2026-11-27', ['2026-08-05', '2026-09-05', '2026-10-05', '2026-11-05']]);
  await assertStable(t);

  // metade antiga com parecida valendo depois: mudar o ritmo sem mexer na data final não pede a confirmação da parecida
  const g = await monthly({ description: 'Luz' });
  await A.editRule(g.id, '2027-03-05', { frequency: 'weekly' });
  assert.equal(rule(g.id).end_date, '2027-03-04');
  assert.equal(A.scheduleImpact(g.id, '2026-12-05', { interval_n: 2 }).similar, null);
  assert.equal(A.scheduleImpact(g.id, '2026-12-05', { interval_n: 2, end_date: '2027-03-04' }).similar, null, 'a tela manda a data final que já estava');
  assert.ok(A.scheduleImpact(g.id, '2026-12-05', { interval_n: 2, end_date: '2027-03-05' }).similar, 'um dia mais longe já pergunta');
});

test('#33 data no limite de 1900..2200: mensagem do campo, nunca o erro cru', async (t) => {
  clock(t);
  const r = await monthly();
  const q = await db.pending();
  const friendly = (field) => (e) => { assert.equal(e.field, field, e.message); assert.doesNotMatch(e.message, /fora do intervalo/); assert.match(e.message, /1900 e 2200/); return true; };
  assert.throws(() => A.scheduleImpact(r.id, '1900-01-01', { frequency: 'weekly' }), friendly('from'));
  await assert.rejects(A.editRule(r.id, '1900-01-01', { frequency: 'weekly' }), friendly('from'));
  assert.equal(await db.pending(), q);
});

// ---------- issue #30: data da ocorrência ao editar ----------

test('#30 mover a ocorrência para a data de outra viva da mesma repetição é recusado no campo, nos três escopos; nada é gravado', async (t) => {
  clock(t);
  const r = await monthly();
  await A.setPaid(tx(r.id, '2027-06-05'), true);
  const q = await db.pending();
  const snap = () => JSON.stringify([app.recurrences, app.transactions]);
  const before = snap();
  for (const scope of ['one', 'following', 'all']) {
    await assert.rejects(A.editRecurring(tx(r.id, '2027-01-05'), scope, { amount_cents: 20000, date: '2027-02-05' }), fieldErr('date', /já tem um lançamento em 05\/02\/2027/), scope);
  }
  await assert.rejects(A.editRecurring(tx(r.id, '2027-01-05'), 'all', { date: '2027-06-05' }), fieldErr('date', /05\/06\/2027/), 'efetivada também ocupa a data');
  await assert.rejects(A.saveTx(tx(r.id, '2027-06-05').id, { date: '2027-07-05' }), fieldErr('date', /05\/07\/2027/), 'efetivada editada direto');
  assert.equal(await db.pending(), q);
  assert.equal(snap(), before);
});

test('#30 data livre, data de ocorrência excluída e (em "esta e as próximas") data de quem fica na repetição antiga seguem valendo', async (t) => {
  clock(t);
  const r = await monthly();
  const all = dates(r.id);
  const moved = (from, to) => all.map((d) => (d === from ? to : d)).sort();

  await A.editRecurring(tx(r.id, '2027-01-05'), 'one', { date: '2027-01-07' });
  assert.deepEqual(dates(r.id), moved('2027-01-05', '2027-01-07'), 'data livre: só a clicada muda');
  await A.editRecurring(tx(r.id, '2027-01-07'), 'all', { amount_cents: 20000, date: '2027-01-05' });
  assert.deepEqual(dates(r.id), all, 'a data que ela mesma deixou está livre');

  await A.deleteRecurring(tx(r.id, '2027-04-05'), 'one');
  await A.editRecurring(tx(r.id, '2027-03-05'), 'one', { date: '2027-04-05' });
  assert.deepEqual(dates(r.id), all.filter((d) => d !== '2027-03-05'), 'excluída não ocupa a data');

  // "esta e as próximas": a clicada vai para a regra nova; 05/12 (anterior) e 05/06 (efetivada) ficam na antiga, sem colisão
  await A.setPaid(tx(r.id, '2027-06-05'), true);
  for (const [from, to] of [['2027-02-05', '2026-12-05'], ['2027-05-05', '2027-06-05']]) {
    const id = tx(r.id, from)?.id ?? app.transactions.find((x) => x.date === from).id;
    await A.editRecurring(app.transactions.find((x) => x.id === id), 'following', { amount_cents: 30000, date: to });
    const now = app.transactions.find((x) => x.id === id);
    assert.equal(now.date, to);
    assert.notEqual(now.recurrence_id, r.id);
  }
  // e recusa a data de uma das seguintes, que são religadas junto com ela
  const n = app.transactions.find((x) => x.date === '2027-07-05');
  await assert.rejects(A.editRecurring(n, 'following', { date: '2027-08-05' }), fieldErr('date', /05\/08\/2027/));
  const live = app.transactions.filter((x) => x.recurrence_id).map((x) => x.date).sort();
  assert.deepEqual(live, [...all.filter((d) => !['2027-02-05', '2027-03-05', '2027-05-05'].includes(d)), '2026-12-05', '2027-06-05'].sort(), 'nenhuma data sumiu nem nasceu');
  await assertStable(t);
});

test('#30 "esta e as próximas" numa ocorrência movida para depois da data final: a repetição antiga não ganha data final posterior', async (t) => {
  clock(t);
  const r = await monthly({ end_date: '2027-03-27' });
  const last = tx(r.id, '2027-03-05');
  await A.editRecurring(last, 'one', { date: '2027-05-06' });
  await A.editRecurring(tx(r.id, '2027-05-06'), 'following', { amount_cents: 20000, date: '2027-05-06' });
  assert.equal(rule(r.id).end_date, '2027-03-27', 'fica o menor entre a data final que já tinha e a véspera');
  const n = other(r.id);
  assert.deepEqual([n.end_date, n.amount_cents, dates(n.id)], ['2027-03-27', 20000, ['2027-05-06']]);
  assert.deepEqual(dates(r.id), expected(r, '2026-08-05', '2027-02-05'));

  const s = await monthly({ description: 'Internet', end_date: '2027-03-27' });
  await A.editRecurring(tx(s.id, '2027-01-05'), 'following', { amount_cents: 20000 });
  assert.equal(rule(s.id).end_date, '2027-01-04', 'véspera quando ela vem antes');
  await assertServerAccepts();
});

// ---------- B1 do review do PR #38: a extensão automática de outro aparelho não pode virar conflito na repetição ----------

const at = (t, y, m, d) => t.mock.timers.setTime(+new Date(y, m - 1, d, 12));
// O outro aparelho (B) abre o app em `today` com o que o servidor tem e estende as repetições ativas como o app faz
// (só regrava a regra quando gera ocorrência). Devolve as datas que gerou.
function otherOpens(today) {
  const made = [];
  for (const r of srv.live('recurrence')) {
    const m = materialize(r, horizon(today), uuidv7);
    if (!m.txs.length) continue;
    m.txs.forEach((x) => (srv.put('transaction', x.id, x.data), made.push(x.data.date)));
    const { id, ...data } = r;
    srv.put('recurrence', id, { ...data, generated_until: m.generated_until });
  }
  return made;
}
// A (este app), em 27/11/2026, com uma mensal do dia 5 em dia com o servidor (05/08/2026..05/11/2027); fica sem rede.
async function deviceA(t, over = {}) {
  clock(t);
  srv = fakeServer(true);
  online = true;
  await A.init({ id: 'u1', email: 'a@x.com' });
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  await A.createRecurrence({ ...RULE, start_date: '2026-08-05', amount_cents: 100000, ...over });
  await settle();
  online = false;
  return app.recurrences[0].id;
}
// B abre o app dias depois (o horizonte dele alcança 05/12/2027: gera e regrava a regra) e A volta a ter rede no dia seguinte.
async function back(t) {
  assert.deepEqual(otherOpens('2026-12-06'), ['2027-12-05'], 'B gerou a ocorrência nova e subiu o rev da regra');
  at(t, 2026, 12, 7);
  online = true;
  await settle();
  assert.equal(await db.pending(), 0);
}
// Dois meses depois os dois aparelhos abrem o app.
async function twoMonthsLater(t) {
  at(t, 2027, 2, 7);
  await settle();
  otherOpens('2027-02-08');
  at(t, 2027, 2, 9);
  await settle();
  assert.equal(await db.pending(), 0);
  assert.deepEqual(plain(app.rejected), []);
  assert.deepEqual(plain(app.transactions), srv.live('transaction'), 'a cópia local ficou igual ao servidor');
  assert.deepEqual(plain(app.recurrences), srv.live('recurrence'));
  noDuplicates();
}
const srvRule = (id) => srv.live('recurrence').find((r) => r.id === id);
const srvPending = (id) => srv.live('transaction').filter((x) => x.recurrence_id === id && x.status === 'pending').sort(byDate);
const mensal = (from, to) => occurrences({ frequency: 'monthly', interval_n: 1, start_date: '2026-08-05', end_date: null }, from, to);

test('#38 B1(a) abrir o app em outro dia sem ocorrência nova não regrava a repetição', async (t) => {
  const id = await deviceA(t);
  online = true;
  const rev = () => srv.rows.get('recurrence/' + id).rev;
  const r0 = rev();
  at(t, 2026, 11, 30);
  await settle();
  assert.equal(rev(), r0, 'nada nasceu: a regra não sobe de rev');
  assert.equal(srvRule(id).generated_until, '2027-11-27');
  at(t, 2026, 12, 6); // o horizonte alcança 05/12/2027
  await settle();
  assert.ok(rev() > r0);
  assert.deepEqual([srvRule(id).generated_until, srvPending(id).at(-1).date], ['2027-12-06', '2027-12-05']);
  const r1 = rev();
  at(t, 2026, 12, 20);
  await settle();
  assert.equal(rev(), r1);
  at(t, 2027, 1, 6);
  await settle();
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2028-01-06'), 'uma por mês, sem buraco nem repetida');
  noDuplicates();
});

test('#38 B1(a) repetição com data final: o horizonte passa dela uma vez (a tela mostra "encerrada") e a regra não é mais regravada', async (t) => {
  const id = await deviceA(t, { end_date: '2027-12-01' });
  online = true;
  assert.equal(srvRule(id).generated_until, '2027-11-27');
  at(t, 2026, 12, 6);
  await settle();
  assert.ok(srvRule(id).generated_until >= '2027-12-01', 'gerou tudo até a data final');
  const r1 = srv.rows.get('recurrence/' + id).rev;
  at(t, 2026, 12, 20);
  await settle();
  assert.equal(srv.rows.get('recurrence/' + id).rev, r1);
  assert.equal(srvPending(id).at(-1).date, '2027-11-05');
});

test('#38 B1 editar "todas" offline e o outro aparelho abre dias depois: sem aviso, a mudança vale inteira', async (t) => {
  const id = await deviceA(t);
  await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 120000 });
  await A.editRecurring(tx(id, '2027-06-05'), 'one', { amount_cents: 99900 }); // depois, um mês com valor próprio
  await back(t);
  assert.equal(srvPending(id).find((x) => x.date === '2027-06-05').amount_cents, 99900, 'o que este aparelho já conhecia não é tocado de novo');
  await A.editRecurring(tx(id, '2027-06-05'), 'one', { amount_cents: 120000 });
  await settle();
  assert.deepEqual(plain(app.rejected), [], 'ninguém mexeu na repetição: não há o que avisar');
  assert.deepEqual([srvRule(id).amount_cents, srvRule(id).active, srvRule(id).end_date], [120000, true, null]);
  assert.ok(srvRule(id).generated_until >= '2027-12-06', 'o generated_until do outro aparelho não recua');
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2027-12-05'));
  assert.deepEqual([...new Set(srvPending(id).map((x) => x.amount_cents))], [120000], 'inclusive a ocorrência que o outro aparelho gerou');
  await twoMonthsLater(t);
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2028-02-05'));
  assert.deepEqual([...new Set(srvPending(id).map((x) => x.amount_cents))], [120000]);
  assert.equal(srv.live('recurrence').length, 1);
});

test('#38 B1 "esta e as próximas" offline e o outro aparelho abre dias depois: a antiga ganha a data final e nada duplica', async (t) => {
  const id = await deviceA(t);
  await A.editRecurring(tx(id, '2027-03-05'), 'following', { amount_cents: 150000 });
  await back(t);
  assert.deepEqual(plain(app.rejected), []);
  const nova = srv.live('recurrence').find((r) => r.id !== id);
  assert.deepEqual([srvRule(id).end_date, srvRule(id).amount_cents, nova.end_date, nova.amount_cents], ['2027-03-04', 100000, null, 150000]);
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2027-02-05'), 'nada da antiga depois da data final');
  assert.deepEqual(srvPending(nova.id).map((x) => x.date), mensal('2027-03-05', '2027-12-05'));
  await twoMonthsLater(t);
  assert.equal(srv.live('recurrence').length, 2);
  assert.equal(srvRule(id).end_date, '2027-03-04', 'a antiga não reabre');
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2027-02-05'));
  assert.deepEqual(srvPending(nova.id).map((x) => x.date), mensal('2027-03-05', '2028-02-05'));
  assert.deepEqual([...new Set(srvPending(nova.id).map((x) => x.amount_cents))], [150000]);
});

test('#38 B1 "encerrar repetição" offline e o outro aparelho abre dias depois: a regra é desativada e nada mais nasce', async (t) => {
  const id = await deviceA(t);
  await A.endRecurrence(id);
  await back(t);
  assert.deepEqual(plain(app.rejected), []);
  assert.deepEqual([srvRule(id).active, srvRule(id).end_date], [false, '2026-11-26']);
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2026-11-26'), 'só as atrasadas ficam');
  await twoMonthsLater(t);
  assert.deepEqual([srvRule(id).active, srvRule(id).end_date], [false, '2026-11-26'], 'não reabre');
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2026-11-26'));
});

// O outro aparelho mudou de verdade a repetição (não só estendeu).
async function trueConflict(t, edit) {
  const id = await deviceA(t);
  const { id: _, ...r } = srvRule(id);
  srv.put('recurrence', id, { ...r, description: 'Aluguel (B)' });
  await edit(id);
  at(t, 2026, 12, 7);
  online = true;
  await settle();
  assert.equal(await db.pending(), 0);
  assert.deepEqual(app.rejected.map((x) => [x.kind, x.id, x.action, x.conflict, x.partial]), [['recurrence', id, 'upsert', true, true]], 'um aviso, dizendo que a ação gravou outros documentos');
  return id;
}

test('#38 B1 conflito verdadeiro na repetição (o outro aparelho mudou a descrição) continua virando aviso', async (t) => {
  const id = await trueConflict(t, (rid) => A.editRecurring(tx(rid, '2027-03-05'), 'all', { amount_cents: 120000 }));
  assert.deepEqual([srvRule(id).amount_cents, srvRule(id).description], [100000, 'Aluguel (B)'], 'a regra de lá não foi sobrescrita');
  assert.equal(app.rejected[0].data.amount_cents, 120000, 'a versão deste aparelho fica guardada');
  const n = srv.ops.length;
  await settle();
  assert.equal(srv.ops.length, n, 'sem laço');
});

// N1 do re-review do PR #38: "Deixar como está" nunca grava nada. A mudança que ficou pela metade é refeita pelo usuário.
for (const [nome, fim] of [['adiou a data final', '2027-12-12'], ['tirou a data final', null]]) {
  test(`#38 N1 mudar o valor offline e o outro aparelho ${nome}: "Deixar como está" não grava nada`, async (t) => {
    const id = await deviceA(t, { end_date: '2027-06-12' });
    await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 120000 });
    // B muda a data final e gera os lançamentos que faltavam, como o app faz (schedulePlan)
    const { id: _, ...r } = srvRule(id);
    const m = materialize({ ...r, id, end_date: fim, generated_until: r.end_date }, horizon('2026-12-06'), uuidv7);
    assert.deepEqual(m.txs.map((x) => x.data.date), mensal('2027-07-05', '2027-12-05'));
    m.txs.forEach((x) => srv.put('transaction', x.id, x.data));
    srv.put('recurrence', id, { ...r, end_date: fim, generated_until: m.generated_until });
    at(t, 2026, 12, 7);
    online = true;
    await settle();
    assert.deepEqual(app.rejected.map((x) => [x.kind, x.id, x.conflict, x.partial, x.data.end_date]), [['recurrence', id, true, true, '2027-06-12']]);
    const was = { n: srv.ops.length, recs: srv.live('recurrence'), txs: srv.live('transaction') };
    await A.dismissRejected(0); // "Deixar como está"
    assert.equal(await db.pending(), 0, 'fila vazia: nada foi gravado');
    await settle();
    assert.deepEqual(plain(app.rejected), []);
    assert.equal(srv.ops.length, was.n, 'nada foi enviado');
    assert.deepEqual(srv.live('recurrence'), was.recs);
    assert.deepEqual(srv.live('transaction'), was.txs);
    assert.deepEqual([srvRule(id).end_date, srvRule(id).amount_cents, srvPending(id).at(-1).date], [fim, 100000, '2027-12-05'], 'a data final de lá e os lançamentos até dezembro ficam');
    assert.deepEqual(plain(app.recurrences), srv.live('recurrence'));
    assert.deepEqual(plain(app.transactions), srv.live('transaction'));
  });
}

test('#38 N1 conflito verdadeiro em "encerrar repetição": "Deixar como está" não grava nada; encerrar de novo vale, sem novo aviso', async (t) => {
  const id = await trueConflict(t, (rid) => A.endRecurrence(rid));
  const n = srv.ops.length;
  await A.dismissRejected(0);
  assert.equal(await db.pending(), 0);
  await settle();
  assert.equal(srv.ops.length, n, 'nada foi enviado');
  assert.deepEqual([srvRule(id).active, srvRule(id).end_date, srvRule(id).description], [true, null, 'Aluguel (B)'], 'a repetição segue como ficou lá');
  await A.endRecurrence(id); // agora o aparelho está em dia
  await settle();
  assert.deepEqual(plain(app.rejected), [], 'sem novo aviso');
  assert.deepEqual([srvRule(id).active, srvRule(id).end_date, srvRule(id).description], [false, '2026-12-06', 'Aluguel (B)']);
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2026-11-26'), 'só as atrasadas ficam');
  await twoMonthsLater(t);
  assert.deepEqual(srvRule(id).active, false, 'não reabre');
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2026-11-26'));
});

test('#38 N1 conflito verdadeiro em "esta e as próximas": "Deixar como está" não grava nada; pôr a data final de novo termina a mudança', async (t) => {
  const id = await trueConflict(t, (rid) => A.editRecurring(tx(rid, '2027-03-05'), 'following', { amount_cents: 150000 }));
  assert.equal(srvRule(id).end_date, null, 'a metade antiga ficou sem a data final: a ação está pela metade');
  const n = srv.ops.length;
  await A.dismissRejected(0);
  assert.equal(await db.pending(), 0);
  await settle();
  assert.equal(srv.ops.length, n, 'nada foi enviado');
  assert.deepEqual([srvRule(id).end_date, srvRule(id).description], [null, 'Aluguel (B)']);
  await A.editRule(id, todayISO(), { end_date: '2027-03-04' });
  await settle();
  assert.deepEqual(plain(app.rejected), [], 'sem novo aviso');
  assert.deepEqual([srvRule(id).end_date, srvRule(id).description, srvRule(id).amount_cents], ['2027-03-04', 'Aluguel (B)', 100000]);
  await twoMonthsLater(t);
  const nova = srv.live('recurrence').find((r) => r.id !== id);
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2027-02-05'));
  assert.deepEqual(srvPending(nova.id).map((x) => x.date), mensal('2027-03-05', '2028-02-05'));
});

test('#38 N1 conflito verdadeiro em "esta e as próximas": "Usar a minha" termina a mudança e tira o que nasceu além do fim', async (t) => {
  const id = await trueConflict(t, (rid) => A.editRecurring(tx(rid, '2027-03-05'), 'following', { amount_cents: 150000 }));
  otherOpens('2026-12-08'); // sem o aviso, a metade antiga segue sendo estendida (neste aparelho ou no outro)
  await settle();
  assert.equal(srvPending(id).at(-1).date, '2027-12-05');
  await A.keepMine(0);
  await settle();
  assert.deepEqual(plain(app.rejected), []);
  assert.deepEqual([srvRule(id).end_date, srvRule(id).description], ['2027-03-04', 'Aluguel'], 'a versão deste aparelho, inteira');
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2027-02-05'));
  await twoMonthsLater(t);
  const nova = srv.live('recurrence').find((r) => r.id !== id);
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2027-02-05'));
  assert.deepEqual(srvPending(nova.id).map((x) => x.date), mensal('2027-03-05', '2028-02-05'));
});

test('#38 B1 a mescla automática acontece uma vez: se a regra muda de novo antes do reenvio, vira aviso', async (t) => {
  const id = await deviceA(t);
  await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 120000 });
  otherOpens('2026-12-06');
  // entre a resposta `stale` e o reenvio, o outro aparelho muda a regra de verdade
  const handle = srv.handle;
  let done = false;
  srv.handle = (url, init) => {
    const out = handle(url, init);
    if (!done && out.results?.some((r) => r.status === 'stale')) {
      done = true;
      const { id: _, ...r } = srvRule(id);
      srv.put('recurrence', id, { ...r, description: 'Aluguel (B)' });
    }
    return out;
  };
  at(t, 2026, 12, 7);
  online = true;
  await settle();
  assert.deepEqual(app.rejected.map((x) => [x.id, x.conflict]), [[id, true]]);
  assert.deepEqual([srvRule(id).amount_cents, srvRule(id).description], [100000, 'Aluguel (B)']);
  assert.equal(await db.pending(), 0);
  // N5: a base ficou guardada (a 1ª resposta foi conflito falso), mas com aviso da regra o acerto pós-pull não mexe em nada
  const twin = srv.live('transaction').find((x) => x.date === '2027-12-05');
  const sent = srv.ops.length;
  await settle();
  assert.equal(srv.ops.length, sent);
  assert.deepEqual(srv.live('transaction').find((x) => x.date === '2027-12-05'), twin);
  assert.equal(twin.description, 'Aluguel');
});

test('#38 B1 sem laço: se a regra sobe de rev de novo antes do reenvio, mesmo só por outra extensão, vira aviso', async (t) => {
  const id = await deviceA(t);
  await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 120000 });
  otherOpens('2026-12-06');
  const handle = srv.handle;
  let n = 0;
  srv.handle = (url, init) => {
    const out = handle(url, init);
    if (out.results?.some((r) => r.status === 'stale')) {
      n++;
      const { id: _, ...r } = srvRule(id);
      srv.put('recurrence', id, { ...r, generated_until: addDays(r.generated_until, 1) }); // sobe o rev a cada tentativa
    }
    return out;
  };
  at(t, 2026, 12, 7);
  online = true;
  await sync.sync();
  assert.equal(n, 2, 'a edição foi enviada duas vezes e parou');
  assert.deepEqual((await db.getMeta('rejected', [])).map((x) => [x.id, x.conflict, x.partial]), [[id, true, true]]);
  assert.equal(await db.pending(), 0);
});

test('#38 B1 tirar a data final offline e o outro aparelho estendeu: o lançamento além da data antiga não se perde', async (t) => {
  const id = await deviceA(t, { end_date: '2027-12-20' });
  assert.deepEqual(otherOpens('2026-12-06'), ['2027-12-05']);
  at(t, 2027, 1, 6); // A segue sem rede um mês: abre o app (estende sozinho) e tira a data final
  await settle();
  await A.editRule(id, '2027-01-06', { end_date: null });
  assert.equal(tx(id, '2028-01-05')?.status, 'pending', 'sem data final, nasce o de 05/01/2028');
  at(t, 2027, 1, 7);
  online = true;
  await settle();
  assert.equal(await db.pending(), 0);
  assert.deepEqual(plain(app.rejected), []);
  assert.equal(srvRule(id).end_date, null);
  // o servidor ainda tinha a data final quando o lançamento chegou (recusa como "além do fim"): vai de novo depois da regra
  assert.deepEqual(srvPending(id).map((x) => x.date), mensal('2026-08-05', '2028-01-05'), 'uma por mês, inclusive 05/01/2028');
  assert.deepEqual(plain(app.transactions), srv.live('transaction'));
  noDuplicates();
});

test('#38 B1 mudar o dia da repetição inteira offline e o outro aparelho estendeu: a ocorrência do dia antigo sai, sem buraco no dia novo', async (t) => {
  const id = await deviceA(t);
  await A.editRule(id, '2026-08-05', { start_date: '2026-08-10' });
  assert.equal(app.recurrences.length, 1, 'sem nada para guardar, a própria regra muda de dia');
  await back(t);
  assert.deepEqual(plain(app.rejected), []);
  const dia10 = (to) => occurrences({ frequency: 'monthly', interval_n: 1, start_date: '2026-08-10', end_date: null }, '2026-08-10', to);
  assert.equal(srvRule(id).start_date, '2026-08-10');
  assert.deepEqual(srvPending(id).map((x) => x.date), dia10('2027-12-07'), 'a de 05/12/2027, gerada lá no dia antigo, saiu');
  await twoMonthsLater(t);
  assert.deepEqual(srvPending(id).map((x) => x.date), dia10('2028-02-09'));
});

test('#38 I3 no app: com aviso de conflito pendente, salvar o item por outra tela mantém o aviso; "Usar a minha" só vale para conflito', async () => {
  srv = fakeServer(true);
  online = true;
  await A.init({ id: 'u1', email: 'a@x.com' });
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  await A.saveTx('t1', { kind: 'expense', description: 'Mercado', amount_cents: 1000, date: todayISO(), account_id: 'acc' });
  await settle();
  online = false;
  await A.saveTx('t1', { notes: 'daqui' });
  const { id, ...there } = srv.live('transaction')[0];
  srv.put('transaction', 't1', { ...there, amount_cents: 5000 });
  online = true;
  await settle();
  assert.deepEqual(app.rejected.map((r) => [r.id, r.conflict]), [['t1', true]]);
  assert.deepEqual([app.status.rejected, app.status.conflicts], [1, 1]);
  await A.setPaid(app.transactions[0], true); // efetivar pela lista
  await settle();
  assert.equal(srv.live('transaction')[0].status, 'paid', 'a edição nova entrou');
  assert.deepEqual(app.rejected.map((r) => [r.id, r.data.notes]), [['t1', 'daqui']], 'e o aviso segue lá, com a versão guardada');
  await A.keepMine(0);
  await settle();
  assert.deepEqual(plain(app.rejected), []);
  assert.deepEqual([srv.live('transaction')[0].notes, srv.live('transaction')[0].status, srv.live('transaction')[0].amount_cents], ['daqui', 'pending', 1000], '"Usar a minha" regrava o documento inteiro do aparelho');

  // recusado comum (não é conflito): "Usar a minha" não faz nada
  await db.settle({ ack: [], rejected: [{ kind: 'transaction', id: 't1', action: 'upsert', error: 'cota', data: { ...there, notes: 'x' } }] });
  await A.reload();
  await A.keepMine(0);
  assert.equal(await db.pending(), 0);
  assert.equal(app.rejected.length, 1);
});

test('#38 servidor falso como o real: reenvio com o mesmo op_id volta `dup` e não aplica de novo', async () => {
  srv = fakeServer(true);
  const post = (ops) => srv.handle('/api/sync', { method: 'POST', body: JSON.stringify({ ops, cursor: 0 }) }).results;
  const op = { op_id: 'o1', kind: 'account', id: 'acc', action: 'upsert', data: { name: 'Conta' } };
  assert.deepEqual(post([op]).map((r) => [r.status, r.rev]), [['ok', 1]]);
  assert.deepEqual(post([op]).map((r) => [r.status, r.rev]), [['dup', 1]], 'ninguém mexeu depois: devolve o rev');
  srv.put('account', 'acc', { name: 'de lá' });
  assert.deepEqual(post([op]).map((r) => [r.status, r.rev]), [['dup', undefined]]);
  assert.equal(srv.rev, 2);
  assert.deepEqual(post([{ ...op, op_id: 'o2', base_rev: -1 }]).map((r) => r.status), ['rejected']);
});

// ---------- re-review do PR #38 ----------

// uma sincronização só, esperando o que o onStatus dispara (acerto pós-pull e extensão)
async function once() {
  await sync.sync();
  await new Promise((r) => realSetTimeout(r, 20));
  await A.idle();
}

test('#38 N3 a exclusão feita pelo acerto pós-pull é automática: se o lançamento mudou lá antes de ela chegar, fica o de lá, sem aviso', async (t) => {
  const id = await deviceA(t);
  await A.endRecurrence(id);
  assert.deepEqual(otherOpens('2026-12-06'), ['2027-12-05']);
  at(t, 2026, 12, 7);
  online = true;
  await once(); // conflito falso resolvido; o acerto enfileira a exclusão da ocorrência que B gerou
  online = false;
  assert.deepEqual((await db.nextOps(10)).map((o) => [o.kind, o.action, o.auto]), [['transaction', 'delete', true]]);
  const { id: tid, ...twin } = srv.live('transaction').find((x) => x.date === '2027-12-05');
  srv.put('transaction', tid, { ...twin, status: 'paid', paid_at: '2026-12-07', notes: 'paguei adiantado' }); // B efetiva
  online = true;
  await settle();
  assert.deepEqual(plain(app.rejected), [], 'o usuário não pediu essa exclusão: sem aviso');
  assert.equal(srv.live('transaction').find((x) => x.id === tid).status, 'paid', 'a efetivada de lá fica');
  assert.deepEqual(plain(app.transactions), srv.live('transaction'));
  assert.equal(await db.pending(), 0);
});

// N2: A abre o app SEM rede antes de agir. Ele mesmo estende a repetição (nascem aqui as datas que B também vai gerar,
// com outro id). As gêmeas de B têm de receber a ação inteira, como qualquer ocorrência que B gerou depois.
const RITMOS = { mensal: { start_date: '2026-08-05' }, diária: { frequency: 'daily', start_date: '2026-11-20' } };
const datas = (r, from, to) => occurrences({ frequency: r.frequency ?? 'monthly', interval_n: 1, start_date: r.start_date, end_date: null }, from, to);
async function extendedBefore(t, over, act) {
  const id = await deviceA(t, over);
  at(t, 2026, 12, 6);
  await settle(); // sem rede: estende com a cópia que tem
  assert.equal(tx(id, '2027-12-05')?.status, 'pending', 'A estendeu offline antes da ação');
  await act(id);
  assert.ok(otherOpens('2026-12-08').includes('2027-12-05'), 'B gerou a mesma data, com outro id');
  at(t, 2026, 12, 9);
  online = true;
  await settle();
  assert.equal(await db.pending(), 0);
  assert.deepEqual(plain(app.rejected), []);
  assert.deepEqual(plain(app.transactions), srv.live('transaction'), 'a cópia local ficou igual ao servidor');
  assert.deepEqual(plain(app.recurrences), srv.live('recurrence'));
  noDuplicates();
  return id;
}

for (const [ritmo, over] of Object.entries(RITMOS)) {
  test(`#38 N2 (${ritmo}) abrir o app sem rede e depois editar "todas": a ocorrência gêmea do outro aparelho ganha o valor novo`, async (t) => {
    const id = await extendedBefore(t, over, (rid) => A.editRecurring(tx(rid, '2027-03-05'), 'all', { amount_cents: 120000 }));
    assert.deepEqual(srvPending(id).map((x) => x.date), datas(over, over.start_date, '2027-12-09'), 'uma por data');
    assert.deepEqual([...new Set(srvPending(id).map((x) => x.amount_cents))], [120000], 'nenhuma pendente com o valor antigo');
    await twoMonthsLater(t);
    assert.deepEqual(srvPending(id).map((x) => x.date), datas(over, over.start_date, '2028-02-09'));
    assert.deepEqual([...new Set(srvPending(id).map((x) => x.amount_cents))], [120000]);
  });

  test(`#38 N2 (${ritmo}) abrir o app sem rede e depois "esta e as próximas": nenhuma data em dobro; as anteriores ficam intactas`, async (t) => {
    let antes;
    const id = await extendedBefore(t, over, (rid) => {
      antes = plain(occ(rid).filter((x) => x.date < '2027-03-05'));
      return A.editRecurring(tx(rid, '2027-03-05'), 'following', { amount_cents: 150000 });
    });
    const nova = srv.live('recurrence').find((r) => r.id !== id);
    assert.deepEqual([srvRule(id).end_date, nova.end_date], ['2027-03-04', null]);
    assert.deepEqual(plain(srv.live('transaction').filter((x) => x.recurrence_id === id)), antes, 'as anteriores ao "a partir de" não mudam; nada da antiga depois do fim');
    assert.deepEqual(srvPending(nova.id).map((x) => x.date), datas(over, '2027-03-05', '2027-12-09'));
    assert.deepEqual([...new Set(srvPending(nova.id).map((x) => x.amount_cents))], [150000]);
    await twoMonthsLater(t);
    assert.deepEqual(plain(srv.live('transaction').filter((x) => x.recurrence_id === id)), antes);
    assert.deepEqual(srvPending(nova.id).map((x) => x.date), datas(over, '2027-03-05', '2028-02-09'));
  });

  test(`#38 N2 (${ritmo}) abrir o app sem rede e depois encerrar: nenhuma pendente depois do fim`, async (t) => {
    const id = await extendedBefore(t, over, (rid) => A.endRecurrence(rid));
    assert.deepEqual([srvRule(id).active, srvRule(id).end_date], [false, '2026-12-05']);
    assert.deepEqual(srvPending(id).map((x) => x.date), datas(over, over.start_date, '2026-12-05'), 'só as atrasadas ficam');
    await twoMonthsLater(t);
    assert.deepEqual(srvRule(id).active, false);
    assert.deepEqual(srvPending(id).map((x) => x.date), datas(over, over.start_date, '2026-12-05'));
  });
}

// N5: condições do acerto pós-pull que não tinham teste (mutações que sobreviviam).
test('#38 N5 o acerto pós-pull não toca em ocorrência efetivada', async (t) => {
  const id = await deviceA(t);
  await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 120000 });
  otherOpens('2026-12-06');
  const { id: tid, ...twin } = srv.live('transaction').find((x) => x.date === '2027-12-05');
  srv.put('transaction', tid, { ...twin, status: 'paid', paid_at: '2026-12-06' });
  at(t, 2026, 12, 7);
  online = true;
  await settle();
  assert.deepEqual(plain(app.rejected), []);
  assert.equal(srvRule(id).amount_cents, 120000);
  assert.deepEqual(srv.live('transaction').find((x) => x.id === tid), { id: tid, ...twin, status: 'paid', paid_at: '2026-12-06' }, 'efetivada fica como foi efetivada');
});

test('#38 N5 o acerto pós-pull roda uma vez só: o que o usuário mudar depois na ocorrência fica', async (t) => {
  const id = await deviceA(t);
  await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 120000 });
  await back(t);
  assert.equal(tx(id, '2027-12-05').amount_cents, 120000, 'o acerto rodou');
  assert.deepEqual(await db.getMeta('merged'), {}, 'e não fica marcado para rodar de novo');
  await A.editRecurring(tx(id, '2027-12-05'), 'one', { amount_cents: 99900 });
  await settle();
  await settle();
  assert.equal(srvPending(id).find((x) => x.date === '2027-12-05').amount_cents, 99900);
});

test('#38 N5 o acerto pós-pull espera a fila esvaziar', async (t) => {
  const id = await deviceA(t);
  await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 120000 });
  otherOpens('2026-12-06');
  at(t, 2026, 12, 7);
  online = true;
  // o usuário grava outra coisa enquanto a sincronização está no pull: ela termina "ok" com a fila ocupada
  const f = globalThis.fetch;
  let saved = false;
  globalThis.fetch = async (url, init) => {
    if (init.method !== 'POST' && !saved) (saved = true, await db.save('account', 'acc2', { name: 'Outra', type: 'cash', initial_balance_cents: 0, archived: false }));
    return f(url, init);
  };
  try {
    await once();
  } finally {
    globalThis.fetch = f;
  }
  assert.equal(await db.pending(), 1);
  assert.deepEqual(Object.keys(await db.getMeta('merged')), [id], 'com fila pendente o acerto fica para a próxima');
  assert.equal(tx(id, '2027-12-05').amount_cents, 100000);
  await settle();
  assert.deepEqual(await db.getMeta('merged'), {});
  assert.equal(srvPending(id).find((x) => x.date === '2027-12-05').amount_cents, 120000);
});

test('#38 N5 ritmo mudado no lugar: a ocorrência que o outro aparelho gerou numa data do ritmo novo fica (a mesma, não outra)', async (t) => {
  const id = await deviceA(t);
  await A.editRule(id, '2026-08-05', { interval_n: 2 }); // 05/08/2026, 05/10, 05/12 … 05/12/2027 cai no ritmo novo
  assert.equal(app.recurrences.length, 1, 'sem nada para guardar, a própria regra muda');
  assert.deepEqual(otherOpens('2026-12-06'), ['2027-12-05']);
  const tid = srv.live('transaction').find((x) => x.date === '2027-12-05').id;
  at(t, 2026, 12, 7);
  online = true;
  await settle();
  assert.deepEqual(plain(app.rejected), []);
  assert.equal(srvRule(id).interval_n, 2);
  const bim = occurrences({ frequency: 'monthly', interval_n: 2, start_date: '2026-08-05', end_date: null }, '2026-08-05', '2027-12-07');
  assert.deepEqual(srvPending(id).map((x) => x.date), bim);
  assert.equal(srvPending(id).at(-1).id, tid, 'a de 05/12/2027 é a que o outro aparelho gerou');
  assert.equal(srv.ops.filter((o) => o.action === 'delete' && o.id === tid).length, 0);
});

// ---------- issue #39: os dois aparelhos geram a mesma data no MESMO dia ----------
// A abre o app sem rede (estende) e age na repetição; B abre o app no mesmo dia e gera a mesma data, com outro id; A volta.
// A regravação automática de A chega igual à do servidor (`ok`), a edição não volta `stale`: o acerto pós-pull tem de
// rodar assim mesmo. Aqui os DOIS aparelhos são o app de verdade: uma cópia local (fake-indexeddb) para cada um.
async function useDevice(box, name, on = true) {
  await A.idle();
  await db.closeDb();
  globalThis.indexedDB = box[name] ??= new IDBFactory();
  A.clearApp();
  online = on;
  await A.init({ id: 'u1', email: 'a@x.com' });
  await settle();
}
const R39 = {
  mensal: { over: { start_date: '2026-08-05' }, from: '2027-03-05' },
  semanal: { over: { frequency: 'weekly', start_date: '2026-08-05' }, from: '2027-03-03' },
  diária: { over: { frequency: 'daily', start_date: '2026-11-20' }, from: '2027-03-05' },
  anual: { over: { frequency: 'yearly', start_date: '2024-12-05' }, from: '2026-12-05' },
};
// família → ação: `all` muda todas as pendentes; `from` só de `from` em diante (regra nova); `end` encerra/corta.
const ACTS39 = {
  'editar "todas"': ['all', (id, from) => A.editRecurring(tx(id, from), 'all', { amount_cents: 120000 })],
  'valor pela tela de Repetições': ['all', (id) => A.editRule(id, rule(id).start_date, { amount_cents: 120000 })],
  '"esta e as próximas"': ['from', (id, from) => A.editRecurring(tx(id, from), 'following', { amount_cents: 120000 })],
  'valor "a partir de"': ['from', (id, from) => A.editRule(id, from, { amount_cents: 120000 })],
  'encerrar': ['end', (id) => A.endRecurrence(id)],
  'data final mais cedo': ['end', (id) => A.editRule(id, rule(id).start_date, { end_date: '2027-06-20' })],
  'excluir "esta e as próximas"': ['end', (id, from) => A.deleteRecurring(tx(id, from), 'following')],
};
const anon = (list) => list.map(({ id, ...x }) => x).sort((a, b) => (a.recurrence_id + a.date).localeCompare(b.recurrence_id + b.date));
const metaEmpty = async (who) => {
  for (const k of ['bases', 'basedocs', 'merged']) assert.deepEqual(await db.getMeta(k, {}), {}, `${who}: meta.${k} vazio no fim`);
};

// Duas edições "todas" seguidas da mesma repetição (sugestão 1 do review do PR #40): na confirmação da segunda a base já
// tem o valor novo; se ela trocasse a que ficou guardada na primeira (`!merged[a.id]` em db.settle), a gêmea ficaria com
// a descrição nova e o valor antigo.
const DUAS39 = {
  'editar "todas" o valor e depois a descrição': ['all', async (id, from) => {
    await A.editRecurring(tx(id, from), 'all', { amount_cents: 120000 });
    await A.editRecurring(tx(id, from), 'all', { description: 'Aluguel novo' });
  }],
};
// [ritmo, ação, B abre no dia seguinte?]. O conjunto que o review do PR #40 mostrou suficiente (as mutações mortas caem
// igual nos 4 ritmos e nas 7 ações; nenhuma é morta por teste do dia seguinte, que o #38 já cobre): no mesmo dia, a mensal
// com todas as ações, a diária com duas (envia em mais de um lote), semanal e anual com uma; no dia seguinte, a mensal
// com uma ação de cada família.
const CASOS39 = [
  ...Object.keys({ ...ACTS39, ...DUAS39 }).map((acao) => ['mensal', acao, 0]),
  ['diária', 'editar "todas"', 0],
  ['diária', 'encerrar', 0],
  ['semanal', '"esta e as próximas"', 0],
  ['anual', 'data final mais cedo', 0],
  ['mensal', 'editar "todas"', 1],
  ['mensal', '"esta e as próximas"', 1],
  ['mensal', 'encerrar', 1],
];

for (const [ritmo, acao, depois] of CASOS39) {
  const { over, from } = R39[ritmo];
  const [fam, act] = ACTS39[acao] ?? DUAS39[acao];
  test(`#39 (${ritmo}) A estende sem rede e faz ${acao}; B abre ${depois ? 'no dia seguinte' : 'no mesmo dia'}: nenhuma ocorrência errada`, async (t) => {
    clock(t);
    srv = fakeServer(true);
    const box = {};
    await useDevice(box, 'A');
    await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
    await A.createRecurrence({ ...RULE, amount_cents: 100000, ...over });
    const id = app.recurrences[0].id;
    await A.setPaid(occ(id)[0], true); // uma efetivada: ninguém pode tocá-la
    await settle();
    const paga = plain(app.transactions.filter((x) => x.status === 'paid'));
    await useDevice(box, 'B');
    assert.equal(app.transactions.length, srv.live('transaction').length, 'B em dia com o servidor');

    at(t, 2026, 12, 6);
    await useDevice(box, 'A', false); // A abre o app sem rede: ele mesmo estende
    assert.equal(rule(id).generated_until, '2027-12-06');
    assert.ok(occ(id).at(-1).date > H, 'A estendeu offline antes da ação');
    const antes = plain(app.transactions);
    await act(id, from);
    const queria = { txs: anon(plain(app.transactions)), recs: plain(app.recurrences) }; // o que o usuário deixou em A
    const fim = rule(id).end_date;

    if (depois) at(t, 2026, 12, 7);
    await useDevice(box, 'B'); // B abre o app: gera as mesmas datas, com outro id, e envia
    assert.ok(srvRule(id).generated_until >= '2027-12-06' && srv.live('transaction').some((x) => x.date > H), 'B gerou a data nova');
    assert.equal(srvRule(id).amount_cents, 100000, 'a ação de A ainda não chegou');

    const check = async (quando) => {
      for (const who of ['A', 'B', 'A']) await useDevice(box, who); // A envia, B recebe, A recebe o que B tiver enviado
      for (const who of ['A', 'B']) {
        await useDevice(box, who);
        assert.equal(await db.pending(), 0, `${quando} ${who}: fila vazia`);
        assert.deepEqual(plain(app.rejected), [], `${quando} ${who}: zero avisos`);
        assert.deepEqual(plain(app.transactions), srv.live('transaction'), `${quando} ${who}: lançamentos iguais ao servidor`);
        assert.deepEqual(plain(app.recurrences), srv.live('recurrence'), `${quando} ${who}: repetições iguais ao servidor`);
        await metaEmpty(`${quando} ${who}`);
      }
      const txs = srv.live('transaction');
      const recs = srv.live('recurrence');
      const pend = txs.filter((x) => x.status === 'pending');
      const limite = fam === 'end' ? fim : horizon(todayISO());
      const esperadas = occurrences({ frequency: 'monthly', interval_n: 1, end_date: null, ...over }, over.start_date, limite);
      assert.deepEqual(txs.map((x) => x.date).sort(), esperadas, `${quando}: uma por data, sem dobro, sem buraco${fam === 'end' ? ', nada depois do fim' : ''}`);
      assert.deepEqual(plain(txs.filter((x) => x.status === 'paid')), paga, `${quando}: efetivada intacta`);
      assert.deepEqual(recs.map(({ generated_until, ...r }) => r), queria.recs.map(({ generated_until, ...r }) => r), `${quando}: as repetições são as que A deixou`);
      if (fam === 'all') assert.deepEqual([...new Set(pend.map((x) => x.amount_cents))], [120000], `${quando}: nenhuma pendente com o valor antigo`);
      if (acao in DUAS39) assert.deepEqual([...new Set(pend.map((x) => x.description))], ['Aluguel novo'], `${quando}: nenhuma pendente com a descrição antiga`);
      if (fam === 'from') {
        assert.deepEqual(plain(txs.filter((x) => x.date < from)), antes.filter((x) => x.date < from), `${quando}: anteriores ao "a partir de" intactas`);
        const nova = recs.find((r) => r.id !== id);
        assert.deepEqual([...new Set(pend.filter((x) => x.date >= from).map((x) => `${x.amount_cents} ${x.recurrence_id === nova.id}`))], ['120000 true'], `${quando}: de "a partir de" em diante, valor novo na repetição nova`);
      }
      if (fam === 'end') assert.deepEqual(plain(txs), antes.filter((x) => x.date <= fim), `${quando}: o que ficou não mudou; nenhuma pendente depois do fim`);
      return txs;
    };
    const txs = await check('na volta');
    if (!depois) assert.deepEqual(anon(txs), queria.txs, 'o servidor ficou como A deixou (só mudam os ids das datas que colidiram)');
    at(t, 2027, 2, 6);
    await check('+2 meses');
    at(t, 2027, 6, 6);
    await check('+6 meses');
  });
}

// Um aparelho só (sem gêmeas): estendeu sem rede, agiu e sincronizou. O acerto pós-pull não tem nada a completar.
for (const [acao, [, act]] of Object.entries(ACTS39)) {
  test(`#39 aparelho só, estendeu sem rede e fez ${acao}: o acerto pós-pull não muda nada`, async (t) => {
    const id = await deviceA(t);
    await A.createRecurrence({ ...RULE, description: 'Luz', start_date: '2026-08-05', amount_cents: 5000 }); // outra repetição
    await A.setPaid(tx(id, '2026-08-05'), true);
    online = true;
    await settle();
    online = false;
    at(t, 2026, 12, 6);
    await settle(); // sem rede: estende
    assert.equal(tx(id, '2027-12-05')?.status, 'pending', 'estendeu offline antes da ação');
    await act(id, '2027-03-05');
    // depois da ação, mexe à mão numa ocorrência que nasceu na extensão sem rede (se a ação a deixou) e numa anterior
    const nova = app.transactions.find((x) => x.date === '2027-12-05' && x.description === 'Aluguel');
    if (nova) await A.saveTx(nova.id, { amount_cents: 77700, notes: 'valor próprio' });
    await A.saveTx(tx(id, '2026-09-05').id, { amount_cents: 88800 });
    assert.ok((await db.nextOps(1e5)).some((o) => o.base?.ext), 'a edição da repetição foi marcada');
    const queria = { txs: plain(app.transactions), recs: plain(app.recurrences) };
    online = true;
    await once();
    assert.equal(await db.pending(), 0, 'o acerto não enfileirou nada');
    await settle();
    assert.deepEqual(plain(app.rejected), []);
    assert.deepEqual(plain(app.transactions), queria.txs, 'nenhum lançamento mudou, nasceu nem saiu');
    assert.deepEqual(plain(app.recurrences), queria.recs);
    assert.deepEqual(srv.live('transaction'), queria.txs);
    assert.equal(srv.ops.filter((o) => o.kind === 'transaction' && o.id === nova?.id && o.data?.amount_cents !== 77700 && o.data?.notes).length, 0);
    await metaEmpty('aparelho só');
  });
}

test('#39 a marca de "já tinha estendido" é local: não vai no push nem no documento; some com a fila; cópia sem `sgu` não marca', async (t) => {
  const id = await deviceA(t);
  at(t, 2026, 12, 6);
  await settle(); // sem rede: estende
  // cópia gravada pela versão anterior do app: sem `sgu` (o `generated_until` local é tudo o que se sabe)
  const raw = await new Promise((ok) => { const r = indexedDB.open('financas', 1); r.onsuccess = () => ok(r.result); });
  const store = () => raw.transaction('entities', 'readwrite').objectStore('entities');
  const got = await new Promise((ok) => { const r = store().get(['recurrence', id]); r.onsuccess = () => ok(r.result); });
  assert.equal(got.sgu, '2027-11-27', 'esta versão guarda o generated_until do servidor');
  const { sgu, ...old } = got;
  await new Promise((ok) => { store().put(old).onsuccess = ok; });
  await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 120000 });
  assert.equal((await db.nextOps(1e5)).some((o) => o.base?.ext), false, 'sem `sgu` não há como saber: não marca');
  await new Promise((ok) => { store().put(got).onsuccess = ok; });
  raw.close();
  await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 130000 });
  assert.equal((await db.nextOps(1e5)).filter((o) => o.base?.ext).length, 1);
  await db.resetLocal();
  assert.equal(await db.getMeta('basedocs'), null, '"começar do zero" limpa');
  await A.reload();
});

test('#39 a marca não sai do aparelho: nada dela no que o servidor recebe nem nos documentos', async (t) => {
  const id = await deviceA(t);
  at(t, 2026, 12, 6);
  await settle();
  await A.editRecurring(tx(id, '2027-03-05'), 'all', { amount_cents: 120000 });
  online = true;
  await settle();
  const sent = JSON.stringify(srv.ops);
  for (const k of ['"ext"', '"sgu"', '"base"', '"multi"']) assert.equal(sent.includes(k), false, `${k} não vai no push`);
  assert.equal(JSON.stringify([...srv.rows.values()]).includes('"ext"'), false);
  assert.equal(JSON.stringify(plain(app.recurrences)).includes('"ext"'), false);
  await metaEmpty('depois do envio');
});

// ---------- issue #41: ação "só esta" numa ocorrência gerada sem rede, quando outro aparelho gerou a mesma data ----------
// A abre o app sem rede em 06/12 (estende: ids X) e age numa ocorrência nova; B abre o app (gera as mesmas datas, ids Y) e
// envia; A volta. As criações de A voltam `conflict`; a ação do usuário tem de valer na ocorrência que ficou (a de B).
const R41 = { mensal: [{ start_date: '2026-08-05' }, '2027-12-05'], diária: [{ frequency: 'daily', start_date: '2026-11-20' }, '2027-12-01'] };
const EDIT41 = { amount_cents: 123400, description: 'Aluguel (reajuste)', notes: 'combinado' };
const PAID41 = { status: 'paid', paid_at: '2026-12-06' };
// ação → [o que A faz na ocorrência, o que muda nela (null = some)]
const ACTS41 = {
  'editar valor, descrição e nota': [(x) => A.editRecurring(x, 'one', EDIT41), EDIT41],
  'efetivar': [(x) => A.setPaid(x, true), PAID41],
  'excluir "só esta"': [(x) => A.deleteRecurring(x, 'one'), null],
  'editar e efetivar': [async (x) => { await A.saveTx(x.id, EDIT41); await A.setPaid(app.transactions.find((y) => y.id === x.id), true); }, { ...EDIT41, ...PAID41 }],
};
// Devolve { box, id, x }: A sem rede, em 06/12, com a ocorrência nova `x` (data `date`) que só ele tem.
// `first`: o que A faz na repetição, já sem rede, ANTES de a ocorrência nascer (review do PR #43, B1).
async function offline41(t, over, date, first) {
  clock(t);
  srv = fakeServer(true);
  const box = {};
  await useDevice(box, 'A');
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  await A.createRecurrence({ ...RULE, amount_cents: 100000, ...over });
  const id = app.recurrences[0].id;
  await settle();
  await useDevice(box, 'B');
  if (first) { await useDevice(box, 'A', false); await first(id); }
  at(t, 2026, 12, 6);
  await useDevice(box, 'A', false);
  const x = tx(id, date);
  assert.ok(x && !srv.rows.has('transaction/' + x.id), 'A gerou a ocorrência sem rede');
  return { box, id, x };
}
// B abre o app (gera as mesmas datas e envia; `touch` mexe na de `x`) e A volta. Devolve a ocorrência de B nessa data.
async function back41({ box, x }, touch) {
  await useDevice(box, 'B');
  const y = srv.live('transaction').find((o) => o.recurrence_id === x.recurrence_id && o.date === x.date);
  assert.ok(y && y.id !== x.id, 'B gerou a mesma data, com outro id');
  if (touch) { await touch(app.transactions.find((o) => o.id === y.id)); await settle(); }
  await useDevice(box, 'A');
  return y;
}
// Os dois aparelhos em dia, iguais ao servidor, uma ocorrência por data, sem marca sobrando; `avisos`: quantos A mostra.
async function settled41({ box, id }, avisos = 0) {
  for (const who of ['B', 'A']) {
    await useDevice(box, who);
    assert.equal(await db.pending(), 0, `${who}: fila vazia`);
    assert.equal(app.rejected.length, who === 'A' ? avisos : 0, `${who}: avisos`);
    assert.deepEqual(plain(app.transactions), srv.live('transaction'), `${who}: lançamentos iguais ao servidor`);
    assert.deepEqual(await db.getMeta('lost', {}), {}, `${who}: meta.lost vazio`);
  }
  const dates = srv.live('transaction').filter((o) => o.recurrence_id === id).map((o) => o.date);
  assert.equal(new Set(dates).size, dates.length, 'nunca duas ocorrências na mesma data');
  for (const k of ['"lost"', '"auto"', '"base"']) assert.equal(JSON.stringify(srv.ops).includes(k), false, `${k} não vai no push`);
}
const srvTx = (id) => srv.live('transaction').find((o) => o.id === id);

for (const [ritmo, [over, date]] of Object.entries(R41)) for (const [acao, [act, want]] of Object.entries(ACTS41)) {
  test(`#41 (${ritmo}) ${acao} numa ocorrência gerada sem rede que o outro aparelho também gerou: vale na que ficou`, async (t) => {
    const s = await offline41(t, over, date);
    await act(s.x);
    const y = await back41(s);
    await settled41(s);
    assert.equal(srvTx(s.x.id), undefined, 'a cópia de A não entrou');
    assert.deepEqual(srvTx(y.id), want ? { ...y, ...want } : undefined, 'a ação do usuário vale na ocorrência de B');
    if (!want) assert.equal(srv.live('transaction').some((o) => o.recurrence_id === s.id && o.date === date), false, 'a data excluída não volta');
    // as outras ocorrências que B gerou (sem ação do usuário em A) não recebem nenhuma operação além da criação
    const novas = new Set(srv.live('transaction').filter((o) => o.date > H).map((o) => o.id));
    assert.deepEqual([...new Set(srv.ops.filter((o) => novas.has(o.id) && !(o.base_rev === 0)).map((o) => o.id))], want ? [y.id] : []);
  });
}

test('#41 sem ação do usuário a ocorrência duplicada é só descartada; avulso, parcela e transferência feitos sem rede chegam como estavam', async (t) => {
  const s = await offline41(t, ...R41.diária);
  await A.saveAccount('acc2', { name: 'Poupança', type: 'savings', initial_balance_cents: 0 });
  await A.saveTx(null, { kind: 'expense', description: 'Mercado', amount_cents: 5000, date: '2026-12-06', account_id: 'acc' });
  await A.saveTx(app.transactions.find((o) => o.description === 'Mercado').id, { amount_cents: 5500 });
  await A.createInstallments({ kind: 'expense', description: 'TV', amount_cents: 90000, date: '2026-12-06', account_id: 'acc' }, 3);
  await A.saveTx(null, { kind: 'transfer', description: 'Guardar', amount_cents: 1000, date: '2026-12-06', account_id: 'acc', transfer_account_id: 'acc2' });
  const meus = plain(app.transactions.filter((o) => !o.recurrence_id));
  assert.equal(meus.length, 5);
  const y = await back41(s);
  const rev = srv.rows.get('transaction/' + y.id).rev;
  assert.deepEqual(await db.getMeta('lost', {}), {}, 'nada a reaplicar');
  await settled41(s);
  assert.equal(srv.rows.get('transaction/' + y.id).rev, rev, 'a ocorrência de B não foi regravada');
  assert.deepEqual(plain(srv.live('transaction').filter((o) => !o.recurrence_id)), meus);
});

test('#41 a ocorrência que ficou foi efetivada no outro aparelho: a edição daqui vira aviso, nada é sobrescrito; "Usar a minha" aplica', async (t) => {
  const s = await offline41(t, ...R41.mensal);
  await A.editRecurring(s.x, 'one', EDIT41);
  const y = await back41(s, (o) => A.setPaid(o, true));
  const la = srvTx(y.id);
  assert.equal(la.status, 'paid');
  const { id, ...minha } = { ...y, ...EDIT41 };
  assert.deepEqual(plain(app.rejected), [{ kind: 'transaction', id, action: 'upsert', label: EDIT41.description, conflict: true, data: minha, error: 'mudou em outro aparelho antes de a sua alteração chegar; ficou valendo a de lá' }]);
  assert.deepEqual([app.status.rejected, app.status.conflicts], [1, 1], 'aparece na barra de status');
  await settled41(s, 1);
  assert.deepEqual(srvTx(id), la, 'continua como B deixou até o usuário escolher');
  await A.keepMine(0);
  await settled41(s);
  assert.deepEqual(srvTx(id), { ...y, ...EDIT41 });
});

test('#41 excluir "só esta" e a que ficou foi editada no outro aparelho: aviso, não exclui; "Deixar como está" mantém', async (t) => {
  const s = await offline41(t, ...R41.mensal);
  await A.deleteRecurring(s.x, 'one');
  const y = await back41(s, (o) => A.saveTx(o.id, { amount_cents: 99900 }));
  assert.deepEqual(app.rejected.map((r) => [r.id, r.action, r.conflict]), [[y.id, 'delete', true]]);
  await A.dismissRejected(0);
  await settled41(s);
  assert.equal(srvTx(y.id).amount_cents, 99900);
});

test('#41 fila em vários lotes, resposta perdida (reenvio) e cópia velha demais (409): a ação ainda vale, uma vez só', async (t) => {
  const s = await offline41(t, ...R41.diária);
  const x2 = tx(s.id, '2027-12-03');
  await A.createRecurrence({ ...RULE, description: 'Café', frequency: 'daily', start_date: '2026-11-01' }); // > 200 operações entre a criação e a ação
  await A.deleteRecurring(s.x, 'one');
  await A.setPaid(x2, true);
  assert.ok((await db.pending()) > 400);
  await useDevice(s.box, 'B');
  srv.gcRev = srv.rev; // A ficou para trás do GC de tombstones: o 1º envio volta 409 e a cópia é trocada
  const handle = srv.handle;
  let lose = 2; // e a resposta de dois envios se perde depois de o servidor aplicar
  srv.handle = (url, init) => { const body = handle(url, init); return init.method === 'POST' && !body.http && lose-- > 0 ? { http: 500, error: 'caiu' } : body; };
  const y = await back41(s);
  const y2 = srv.live('transaction').find((o) => o.recurrence_id === s.id && o.date === x2.date);
  await settled41(s);
  assert.ok(lose < 1, 'as respostas se perderam de fato');
  assert.equal(srv.live('transaction').some((o) => o.recurrence_id === s.id && o.date === s.x.date), false, 'excluída');
  assert.deepEqual(y2, { ...y, id: y2.id, date: x2.date, ...PAID41 }, 'efetivada na ocorrência de B');
  assert.equal(srv.ops.filter((o) => o.id === y.id && o.action === 'delete').length, 1, 'uma exclusão só');
});

test('#41 os dois aparelhos efetivaram a mesma ocorrência no mesmo dia: já está como o usuário deixou, sem aviso', async (t) => {
  const s = await offline41(t, ...R41.mensal);
  await A.setPaid(s.x, true);
  const y = await back41(s, (o) => A.setPaid(o, true));
  await settled41(s);
  assert.deepEqual(srvTx(y.id), { ...y, ...PAID41 });
});

test('#41 ocorrência movida de data sem rede entra sozinha (a data nova está livre): nada é reaplicado nem recusado', async (t) => {
  const s = await offline41(t, ...R41.mensal);
  await A.editRecurring(s.x, 'one', { date: '2027-12-10' });
  const y = await back41(s);
  await settled41(s);
  assert.equal(srvTx(s.x.id).date, '2027-12-10');
  assert.deepEqual(srvTx(y.id), y, 'a de B fica como estava (limitação: as duas ficam, visíveis)');
});

test('#41 a marca é local: "começar do zero" limpa', async () => {
  await db.setMeta('lost', { x: { base: {}, data: null } });
  await db.resetLocal();
  assert.equal(await db.getMeta('lost'), null);
});

// ---------- review do PR #43 ----------

// B1: a repetição é editada sem rede ANTES de a ocorrência nascer. A edição volta conflito falso e vai de novo; a criação
// de X espera por ela na fila, e TODAS as operações de X têm de esperar junto. A exclusão não tem `data`: se saísse da
// fila no 1º envio, o acerto acharia só o "efetivar" (ou nada) e EFETIVARIA a ocorrência do outro aparelho (ou a deixaria).
const FIRST41 = {
  'data final': (id) => A.editRule(id, rule(id).start_date, { end_date: '2028-06-30' }),
  'valor em "todas"': (id) => A.editRecurring(occ(id).find((o) => o.status === 'pending'), 'all', { amount_cents: 120000 }),
};
const DEL41 = {
  'excluir "só esta"': (x) => A.deleteRecurring(x, 'one'),
  'efetivar e excluir "só esta"': async (x) => { await A.setPaid(x, true); await A.deleteRecurring(app.transactions.find((o) => o.id === x.id), 'one'); },
};
// [ritmo, edição da repetição no passo 1, ação em X, Y nasceu diferente de X (aviso de exclusão em vez de excluir)]
for (const [ritmo, antes, acao, aviso] of [
  ['mensal', 'data final', 'efetivar e excluir "só esta"', 0],
  ['diária', 'data final', 'excluir "só esta"', 0],
  ['mensal', 'valor em "todas"', 'excluir "só esta"', 1],
  ['mensal', 'valor em "todas"', 'efetivar e excluir "só esta"', 1],
]) {
  test(`#43 B1 (${ritmo}) ${antes} editada sem rede antes de a ocorrência nascer, depois ${acao}: ${aviso ? 'aviso de exclusão' : 'a que ficou é excluída'}, nunca efetivada`, async (t) => {
    const s = await offline41(t, ...R41[ritmo], FIRST41[antes]);
    await DEL41[acao](s.x);
    const y = await back41(s);
    assert.deepEqual(app.rejected.map((r) => [r.id, r.action, r.conflict]), aviso ? [[y.id, 'delete', true]] : []);
    await settled41(s, aviso);
    assert.equal(srv.ops.some((o) => o.id === y.id && o.data?.status === 'paid'), false, 'a ocorrência de B nunca é efetivada');
    if (aviso) {
      assert.deepEqual(srvTx(y.id), { ...y, amount_cents: 120000 }, 'fica pendente (com o valor novo da repetição) até o usuário escolher');
      await A.keepMine(0);
      await settled41(s);
    }
    assert.equal(srvTx(y.id), undefined, 'excluída');
    assert.equal(srv.live('transaction').some((o) => o.recurrence_id === s.id && o.date === s.x.date), false, 'a data excluída não volta');
  });
}

// S1: um pull cai entre a leitura e a gravação do acerto (outro `sync` disparado por `online`/`visibilitychange`). A
// reaplicação tem de subir com o rev que o acerto LEU: o servidor responde `stale` e vira aviso, em vez de passar por cima.
test('#43 S1 pull entre a leitura e a gravação do acerto: a reaplicação vira aviso, a edição do outro aparelho fica', async (t) => {
  const id = await deviceA(t);
  const { id: yid, ...y } = tx(id, '2027-03-05');
  await db.setMeta('lost', { x: { base: y, data: { ...y, ...PAID41 } } });
  const raw = await db.openDb();
  const open = raw.transaction.bind(raw);
  let step = 0; // 0 → 1: o acerto leu `meta.lost`; 1 → 2: abriu a leitura dos lançamentos (o pull entra logo atrás dela)
  let pulled;
  raw.transaction = (names, mode) => {
    const tr = open(names, mode);
    if (step === 1 && names[0] === 'entities') {
      step = 2;
      srv.put('transaction', yid, { ...y, amount_cents: 99900 }); // B edita a ocorrência
      pulled = db.applyChanges([srv.rows.get('transaction/' + yid)], srv.rev);
    }
    if (step === 0 && names[0] === 'meta') {
      const store = tr.objectStore.bind(tr);
      tr.objectStore = (n) => { const st = store(n); const get = st.get.bind(st); st.get = (k) => (k === 'lost' && step === 0 && (step = 1), get(k)); return st; };
    }
    return tr;
  };
  online = true;
  await settle();
  await pulled;
  assert.equal(step, 2, 'o pull entrou no meio do acerto');
  assert.deepEqual(srvTx(yid), { id: yid, ...y, amount_cents: 99900 }, 'a edição de B não foi sobrescrita');
  assert.deepEqual(app.rejected.map((r) => [r.id, r.action, r.conflict]), [[yid, 'upsert', true]]);
  assert.deepEqual(plain(app.transactions), srv.live('transaction'));
  assert.equal(await db.pending(), 0);
});

// Lacunas de teste do review (item 5): mutações que sobreviviam.
test('#43 (a) sem ação do usuário e a que ficou foi efetivada no outro aparelho: duplicata só descartada, zero avisos', async (t) => {
  const s = await offline41(t, ...R41.mensal);
  const y = await back41(s, (o) => A.setPaid(o, true));
  await settled41(s);
  assert.deepEqual(srvTx(y.id), { ...y, ...PAID41 });
});

test('#43 (b) efetivar a ocorrência e encurtar a repetição: a efetivação chega antes do acerto da repetição, que só tira pendentes', async (t) => {
  const s = await offline41(t, ...R41.mensal);
  await A.setPaid(s.x, true);
  await A.editRule(s.id, rule(s.id).start_date, { end_date: '2027-06-20' });
  const y = await back41(s);
  await settled41(s);
  assert.deepEqual(srvTx(y.id), { ...y, ...PAID41 }, 'efetivada na ocorrência de B, que não sai com as pendentes além do fim');
});

test('#43 (c) gravação do usuário durante a sincronização: o acerto espera a fila esvaziar', async (t) => {
  const s = await offline41(t, ...R41.mensal);
  await A.setPaid(s.x, true);
  await useDevice(s.box, 'B');
  const y = srv.live('transaction').find((o) => o.recurrence_id === s.id && o.date === s.x.date);
  await useDevice(s.box, 'A', false);
  const handle = srv.handle;
  let late; // o usuário grava outra coisa enquanto o pull está em andamento
  srv.handle = (url, init) => { if (init.method !== 'POST') late ??= db.save('account', 'acc2', { name: 'Poupança', type: 'savings', initial_balance_cents: 0, archived: false }); return handle(url, init); };
  online = true;
  await once();
  await late;
  srv.handle = handle;
  assert.equal(await db.pending(), 1, 'a sincronização terminou com a fila ocupada');
  assert.deepEqual(Object.keys(await db.getMeta('lost', {})), [s.x.id], 'a marca fica para a próxima');
  assert.deepEqual(srvTx(y.id), y, 'nada gravado na ocorrência de B ainda');
  await settled41(s);
  assert.deepEqual(srvTx(y.id), { ...y, ...PAID41 });
});

test('#44 desfazer exclusão: volta com id novo e o mesmo conteúdo, e o servidor fica com ela', async () => {
  srv = fakeServer(true);
  online = true;
  await A.init({ id: 'u1', email: 'a@x.com' });
  await A.saveAccount('acc', { name: 'Conta', type: 'checking', initial_balance_cents: 0 });
  const id = await A.saveTx(null, { description: 'Mercado', amount_cents: 4590, date: todayISO(), account_id: 'acc', notes: 'feira', status: 'paid', paid_at: todayISO() });
  await settle();
  const t = { ...app.transactions.find((x) => x.id === id) };
  await A.deleteTx(t);
  await settle(); // a exclusão já chegou: regravar o mesmo id voltaria `gone`
  const back = await A.restoreTx(t);
  await settle();
  assert.notEqual(back, id);
  const { id: _, ...data } = t;
  assert.deepEqual(srv.live('transaction'), [{ id: back, ...data }]);
  assert.deepEqual(plain(app.transactions), srv.live('transaction'));
  assert.deepEqual(plain(app.rejected), []);
});
