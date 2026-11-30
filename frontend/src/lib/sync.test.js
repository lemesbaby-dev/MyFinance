// node --test  (IndexedDB simulado por fake-indexeddb; o "servidor" é um fetch falso em memória)
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => JSON.stringify({ url: '', token: 't' }), setItem() {} };

const db = await import('./db.js');
const { sync, save, remove } = await import('./sync.js');
const { uuidv7 } = await import('./uuid.js');

// Servidor falso com a mesma semântica do real: dup por op_id, rev crescente, tombstone e, com `base_rev` na operação,
// a regra da issue #26 (reimplementação em JS de store/sync.go `apply`; a fonte da verdade é o Go, testado em baserev_test.go).
// `old: true` = servidor anterior à #26 (rollback): recusa o campo `base_rev` e não devolve `rev` nos resultados.
function fakeServer() {
  const s = { rev: 0, gcRev: 0, rows: new Map(), seen: new Set(), online: true, loseResponse: false, forced: {}, applied: [], page: Infinity, old: false, posts: 0 };
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // GC do servidor real: descarta os tombstones e guarda o maior rev descartado.
  s.gc = () => {
    for (const [k, r] of s.rows) if (r.deleted) (s.rows.delete(k), (s.gcRev = Math.max(s.gcRev, r.rev)));
  };
  const resync = { ok: false, status: 409, json: async () => ({ error: 'aparelho muito tempo sem sincronizar', resync: true }) };
  globalThis.fetch = async (url, init) => {
    if (!s.online) throw new TypeError('offline');
    const path = new URL(url, 'http://x');
    let body;
    if (init.method === 'POST') {
      const sent = JSON.parse(init.body);
      s.posts++;
      // o servidor real recusa campo desconhecido: marcas locais da fila (seq, create, auto) não podem vazar
      const known = ['op_id', 'kind', 'id', 'action', 'data', ...(s.old ? [] : ['base_rev'])];
      const bad = sent.ops.flatMap((op) => Object.keys(op)).find((k) => !known.includes(k));
      if (bad) return { ok: false, status: 400, json: async () => ({ error: `JSON inválido: json: unknown field "${bad}"` }) };
      if ((sent.cursor ?? 0) < s.gcRev) return resync;
      const own = new Map(); // rev que este lote deixou em cada documento
      const results = sent.ops.map((op) => {
        const k = op.kind + '/' + op.id;
        const row = s.rows.get(k);
        const res = (status, rev) => (rev !== undefined && own.set(k, rev), { op_id: op.op_id, status, ...(!s.old && rev !== undefined && { rev }) });
        const same = row && (op.action === 'delete' ? row.deleted : !row.deleted && eq(row.data, op.data));
        if (op.base_rev < 0) return { op_id: op.op_id, status: 'rejected', error: 'base_rev inválido' };
        if (s.seen.has(op.op_id)) return res('dup', same ? row.rev : undefined);
        if (s.forced[op.id]) return { op_id: op.op_id, status: s.forced[op.id], error: 'forçado' }; // só `ok` entra em seen
        if (op.action === 'upsert' && row?.deleted) return res('gone');
        if (op.action === 'delete' && (!row || row.deleted)) return (s.seen.add(op.op_id), res('ok')); // desconhecido ou já excluído: nada a gravar, sem rev
        const base = own.has(k) && op.base_rev !== undefined ? own.get(k) : op.base_rev;
        if (base !== undefined && row && !row.deleted) {
          if (same) return (s.seen.add(op.op_id), res('ok', row.rev));
          if (base < row.rev) return { ...res('stale'), rev: row.rev, data: row.data };
        }
        s.seen.add(op.op_id);
        s.applied.push(op);
        s.rows.set(k, { kind: op.kind, id: op.id, rev: ++s.rev, deleted: op.action === 'delete', data: op.data ?? {} });
        return res('ok', s.rev);
      });
      if (s.loseResponse) throw new TypeError('rede caiu depois de aplicar');
      body = { results };
    } else {
      const since = Number(path.searchParams.get('since'));
      const all = [...s.rows.values()].filter((r) => r.rev > since).sort((a, b) => a.rev - b.rev);
      if (since < s.gcRev && path.searchParams.get('full') !== '1') return resync;
      const changes = all.slice(0, s.page);
      const more = all.length > changes.length;
      body = { changes, cursor: Math.max(changes.at(-1)?.rev ?? since, more ? 0 : s.gcRev), more, rev: s.rev };
    }
    return { ok: true, status: 200, json: async () => body };
  };
  return s;
}

let srv;
beforeEach(async () => {
  await db.closeDb();
  globalThis.indexedDB = new IDBFactory(); // banco limpo por teste
  srv = fakeServer();
});

const acc = { name: 'Nubank', type: 'checking', initial_balance_cents: 0, archived: false };

test('uuidv7: formato, versão e ordem de criação', async () => {
  const a = uuidv7();
  await new Promise((r) => setTimeout(r, 3));
  const b = uuidv7();
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(a < b, 'ids novos ordenam depois');
});

test('offline: grava local e enfileira; ao voltar a rede, envia tudo', async () => {
  srv.online = false;
  await save('account', 'acc1', acc);
  await save('transaction', 'tx1', { description: 'Mercado' });
  assert.equal((await db.list('account')).length, 1, 'visível localmente sem rede');
  assert.equal(await db.pending(), 2);
  assert.deepEqual(await sync(), { ok: false, offline: true });
  assert.equal(await db.pending(), 2, 'nada se perde sem rede');

  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(await db.pending(), 0);
  assert.deepEqual(srv.applied.map((o) => o.id), ['acc1', 'tx1'], 'ordem da fila preservada');
});

test('rede cai DEPOIS de o servidor aplicar: reenvio com o mesmo op_id não duplica', async () => {
  await save('account', 'acc1', acc);
  srv.loseResponse = true;
  const r1 = await sync();
  assert.equal(r1.ok, false);
  assert.equal(await db.pending(), 1, 'sem confirmação, continua na fila');
  const [op] = await db.nextOps(10);

  srv.loseResponse = false;
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(await db.pending(), 0);
  assert.equal(srv.applied.length, 1, 'o servidor aplicou uma única vez');
  assert.equal(srv.seen.has(op.op_id), true);
});

test('pull traz mudanças de outro aparelho e tombstone apaga o local', async () => {
  srv.rows.set('account/acc9', { kind: 'account', id: 'acc9', rev: ++srv.rev, deleted: false, data: acc });
  await sync();
  assert.equal((await db.list('account'))[0].id, 'acc9');
  assert.equal(await db.getMeta('cursor'), 1);

  srv.rows.set('account/acc9', { kind: 'account', id: 'acc9', rev: ++srv.rev, deleted: true, data: {} });
  await sync();
  assert.equal((await db.list('account')).length, 0);
  assert.equal(await db.getMeta('cursor'), 2);
});

test('edição local pendente não é sobrescrita pelo pull', async () => {
  await db.applyChanges([{ kind: 'account', id: 'a', deleted: false, data: { ...acc, name: 'Antigo' } }], 1);
  await db.save('account', 'a', { ...acc, name: 'Editado offline' });
  await db.applyChanges([{ kind: 'account', id: 'a', deleted: false, data: { ...acc, name: 'Servidor' } }], 2);
  assert.equal((await db.get('account', 'a')).name, 'Editado offline');
});

test('excluir: some local, vira operação de delete', async () => {
  await save('account', 'acc1', acc);
  await sync();
  await remove('account', 'acc1');
  assert.equal((await db.list('account')).length, 0);
  await sync();
  assert.equal(srv.rows.get('account/acc1').deleted, true);
});

test('conflict descarta a cópia local; rejected fica registrado para a interface', async () => {
  await save('transaction', 'dup', { description: 'ocorrência duplicada' });
  await save('transaction', 'ruim', { description: 'x' });
  srv.forced = { dup: 'conflict', ruim: 'rejected' };
  await sync();
  assert.equal(await db.pending(), 0, 'respondidas, saem da fila');
  assert.equal(await db.get('transaction', 'dup'), null, 'duplicata local descartada');
  const rej = await db.getMeta('rejected');
  assert.equal(rej.length, 1);
  assert.equal(rej[0].id, 'ruim');
  assert.equal(rej[0].error, 'forçado');
});

test('troca de usuário no mesmo aparelho zera a cópia local', async () => {
  assert.equal(await db.ensureUser('ana'), true);
  await save('account', 'a1', acc);
  assert.equal(await db.ensureUser('ana'), false, 'mesmo usuário preserva');
  assert.equal((await db.list('account')).length, 1);
  await sync(); // sem pendências
  assert.equal(await db.ensureUser('bia'), true);
  assert.equal((await db.list('account')).length, 0, 'dados da Ana não aparecem para a Bia');
  assert.equal(await db.pending(), 0);
});

test('troca de usuário com pendências não apaga nada', async () => {
  await db.ensureUser('ana');
  await save('account', 'a1', acc);
  await assert.rejects(db.ensureUser('bia'), { message: 'PENDING_OTHER_USER' });
  assert.equal((await db.list('account')).length, 1);
  assert.equal(await db.pending(), 1);
  assert.equal(await db.getMeta('user'), 'ana');
});

test('tx aborta quando a escrita falha no meio: nada parcial', async () => {
  await assert.rejects(
    db.applyChanges(
      [
        { kind: 'account', id: 'ok', deleted: false, data: acc },
        { kind: 'account', id: 'ruim', deleted: false, data: { f: () => 1 } }, // não clonável
      ],
      9,
    ),
  );
  assert.equal((await db.list('account')).length, 0, 'a primeira gravação foi desfeita');
  assert.equal(await db.getMeta('cursor'), null);
});

test('op recusada não entra em seen (reenvio devolveria o mesmo status)', async () => {
  await save('transaction', 'ruim', { description: 'x' });
  srv.forced = { ruim: 'rejected' };
  const [op] = await db.nextOps(10);
  await sync();
  assert.equal(srv.seen.has(op.op_id), false);
});

test('status diferente de ok/dup zera o cursor para reconciliar o que o pull pulou', async () => {
  srv.rows.set('account/x', { kind: 'account', id: 'x', rev: ++srv.rev, deleted: false, data: acc });
  await sync();
  assert.equal(await db.getMeta('cursor'), 1);
  await save('transaction', 'ruim', { description: 'x' });
  srv.forced = { ruim: 'rejected' };
  const since = [];
  const f = globalThis.fetch;
  globalThis.fetch = (url, init) => (init.method === 'GET' && since.push(new URL(url, 'http://x').searchParams.get('since')), f(url, init));
  await sync();
  assert.equal(since[0], '0', 'pull refeito do zero');
});

test('pull pagina enquanto more=true', async () => {
  for (const id of ['a', 'b', 'c']) srv.rows.set('account/' + id, { kind: 'account', id, rev: ++srv.rev, deleted: false, data: acc });
  srv.page = 2;
  await sync();
  assert.equal((await db.list('account')).length, 3);
  assert.equal(await db.getMeta('cursor'), 3);
});

test('servidor restaurado de backup (cursor > rev): reenfileira tudo e refaz o pull', async () => {
  await save('account', 'a1', acc);
  await sync();
  await db.setMeta('cursor', 50); // o app já tinha visto rev 50; o servidor voltou atrás
  srv.rows.clear();
  srv.rev = 0;
  srv.seen.clear();
  srv.applied.length = 0;
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(srv.rows.has('account/a1'), true, 'a cópia local voltou para o servidor');
  assert.equal(await db.pending(), 0);
  assert.equal((await db.list('account')).length, 1);
  assert.equal(await db.getMeta('cursor'), 1);
});

// ---------- recusados, gone, lotes que dão 400/413, db ----------

const failWith = (status, when) => {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (init.method === 'POST') {
      const ops = JSON.parse(init.body).ops;
      sent.push(ops.length);
      if (when(ops)) return { ok: false, status, json: async () => ({ error: status === 413 ? 'corpo grande demais' : 'JSON inválido' }) };
    }
    return real(url, init);
  };
  return sent;
};

test('gone entra na lista de recusados com mensagem clara (e some do local pelo tombstone)', async () => {
  await save('transaction', 'tx1', { description: 'Mercado' });
  srv.forced = { tx1: 'gone' };
  srv.rows.set('transaction/tx1', { kind: 'transaction', id: 'tx1', rev: ++srv.rev, deleted: true, data: {} });
  await sync();
  const rej = await db.getMeta('rejected');
  assert.equal(rej.length, 1);
  assert.deepEqual([rej[0].id, rej[0].error, rej[0].label], ['tx1', 'foi excluído em outro aparelho', 'Mercado']);
  assert.equal(await db.pending(), 0);
  assert.equal(await db.get('transaction', 'tx1'), null);
});

test('corrigir (gravar de novo) um recusado tira da lista; descartar é atômico e reconcilia', async () => {
  await save('transaction', 'ruim', { description: 'x' });
  srv.forced = { ruim: 'rejected' };
  await sync();
  assert.equal((await db.getMeta('rejected')).length, 1);
  await save('transaction', 'ruim', { description: 'corrigido' });
  assert.equal((await db.getMeta('rejected')).length, 0, 'regravar = corrigir');
  srv.forced = { ruim: 'rejected' };
  await sync();
  assert.equal((await db.getMeta('rejected')).length, 1);
  assert.equal((await db.dismissRejectedAt(0)).id, 'ruim');
  assert.equal((await db.getMeta('rejected')).length, 0);
  assert.equal(await db.get('transaction', 'ruim'), null, 'cópia que nunca chegou ao servidor é descartada');
  assert.equal(await db.getMeta('cursor'), 0);
});

test('400 no lote: divide ao meio até achar a op ruim, que vai para recusados sem travar a fila', async () => {
  for (const id of ['a', 'b', 'poison', 'd', 'e']) await save('transaction', id, { description: id });
  const sent = failWith(400, (ops) => ops.some((o) => o.id === 'poison'));
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(await db.pending(), 0, 'fila esvaziou');
  assert.deepEqual([...srv.rows.keys()].sort(), ['transaction/a', 'transaction/b', 'transaction/d', 'transaction/e']);
  const rej = await db.getMeta('rejected');
  assert.deepEqual(rej.map((r) => [r.id, r.error]), [['poison', 'JSON inválido']]);
  assert.ok(sent.includes(1) && sent[0] === 5, `tentou o lote inteiro e depois pedaços: ${sent}`);
});

test('413: lote grande demais é dividido e tudo chega', async () => {
  for (let i = 0; i < 6; i++) await save('transaction', 't' + i, { description: 'x' });
  failWith(413, (ops) => ops.length > 2);
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(srv.rows.size, 6);
  assert.equal((await db.getMeta('rejected', [])).length, 0);
});

test('lote respeita o limite de bytes (~600 KB)', async () => {
  const big = 'x'.repeat(250_000);
  for (let i = 0; i < 5; i++) await save('transaction', 'g' + i, { description: big });
  const sent = failWith(200, () => false);
  await sync();
  assert.ok(sent.every((n) => n <= 2), `lotes: ${sent}`);
  assert.equal(srv.rows.size, 5);
});

test('openDb: promise rejeitada não fica guardada; reabre depois', async () => {
  const real = globalThis.indexedDB;
  await db.closeDb();
  globalThis.indexedDB = { open() { throw new Error('storage indisponível'); } };
  await assert.rejects(db.list('account'), /storage indisponível/);
  globalThis.indexedDB = real;
  assert.deepEqual(await db.list('account'), [], 'a segunda tentativa funciona');
});

test('onversionchange fecha a conexão para a outra aba poder atualizar', async () => {
  await db.list('account'); // abre
  const upgraded = await new Promise((ok, fail) => {
    const r = indexedDB.open('financas', 2);
    r.onsuccess = () => (r.result.close(), ok(true));
    r.onerror = () => fail(r.error);
    r.onblocked = () => fail(new Error('nossa conexão não fechou'));
  });
  assert.equal(upgraded, true);
});

test('applyChanges confere a geração dentro da transação', async () => {
  const g = db.generation();
  await db.wipe(); // sobe a geração: um pull em andamento não pode gravar nada depois
  await assert.rejects(db.applyChanges([{ kind: 'account', id: 'x', deleted: false, data: acc }], 5, g), /usuário mudou/);
  assert.equal((await db.list('account')).length, 0);
  assert.equal(await db.getMeta('cursor'), null);
});

test('resetLocal limpa dados, fila, recusados e cursor, mas mantém usuário e synced', async () => {
  await db.setMeta('user', 'u1');
  await db.setMeta('synced', true);
  await db.setMeta('cursor', 7);
  await db.setMeta('rejected', [{ kind: 'account', id: 'r', action: 'upsert' }]);
  await db.save('account', uuidv7(), acc);
  await db.resetLocal();
  assert.equal((await db.list('account')).length, 0);
  assert.equal(await db.pending(), 0);
  assert.equal(await db.unsent(), 0);
  assert.equal(await db.getMeta('cursor'), null);
  assert.equal(await db.getMeta('user'), 'u1');
  assert.equal(await db.getMeta('synced'), true);
});

// ---------- GC de tombstones no servidor: cópia local antiga demais é refeita ----------

const put = (id, data, deleted = false) => srv.rows.set('account/' + id, { kind: 'account', id, rev: ++srv.rev, deleted, data });
const names = async () => (await db.list('account')).map((a) => a.id + '=' + a.name).sort();

test('ressincronização: a cópia local fica igual à do servidor e a fila pendente sobrevive', async () => {
  for (const id of ['a', 'b', 'c']) put(id, { ...acc, name: id });
  await sync();
  srv.online = false; // o aparelho some por muito tempo, com alterações na fila
  await save('account', 'b', { ...acc, name: 'b editado offline' });
  await save('account', 'novo', { ...acc, name: 'criado offline' });
  await remove('account', 'c');
  await sync();
  assert.equal(await db.pending(), 3);

  put('a', {}, true); // outro aparelho exclui `a` e cria `d`; o GC descarta o tombstone de `a`
  put('d', { ...acc, name: 'd' });
  srv.gc();
  assert.equal(srv.rows.has('account/a'), false);

  // só a troca da cópia local, ainda sem enviar nada: o que o servidor tem + a fila reaplicada
  await db.replaceAll([...srv.rows.values()], srv.rev);
  assert.deepEqual(await names(), ['b=b editado offline', 'd=d', 'novo=criado offline'], '`a` saiu; a fila continua valendo');
  assert.equal(await db.pending(), 3, 'a fila sobrevive');
  assert.equal((await db.getMeta('rejected', [])).length, 0);
});

test('ressincronização pelo sync: push recusado, cópia refeita em páginas, fila reenviada', async () => {
  for (const id of ['a', 'b', 'c']) put(id, { ...acc, name: id });
  await sync();
  srv.online = false;
  await save('account', 'b', { ...acc, name: 'b editado offline' });
  await save('account', 'novo', { ...acc, name: 'criado offline' });
  await sync();
  srv.online = true;
  put('a', {}, true);
  put('d', { ...acc, name: 'd' });
  srv.gc();
  srv.page = 2;

  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await names(), ['b=b editado offline', 'c=c', 'd=d', 'novo=criado offline']);
  const live = [...srv.rows.values()].filter((r) => !r.deleted).map((r) => r.id + '=' + r.data.name).sort();
  assert.deepEqual(live, await names(), 'local e servidor iguais');
  assert.equal(await db.pending(), 0);
  assert.equal((await db.getMeta('rejected', [])).length, 0);
  assert.ok((await db.getMeta('cursor')) >= srv.gcRev, 'cursor passou do marco: o próximo sync é incremental');
  const gets = [];
  const f = globalThis.fetch;
  globalThis.fetch = (url, init) => (init.method === 'GET' && gets.push(url), f(url, init));
  assert.deepEqual(await sync(), { ok: true });
  assert.ok(gets.length === 1 && !gets[0].includes('full'), `segue incremental: ${gets}`);
});

test('ressincronização sem documento com rev alto: o cursor alcança o marco e não entra em laço', async () => {
  put('a', { ...acc, name: 'a' });
  put('b', { ...acc, name: 'b' });
  await sync();
  put('b', {}, true);
  srv.gc(); // sobra só `a` (rev 1); marco = 3
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await names(), ['a=a']);
  assert.equal(await db.getMeta('cursor'), srv.gcRev);
  await save('account', 'z', { ...acc, name: 'z' });
  assert.deepEqual(await sync(), { ok: true }, 'o push seguinte não é mais recusado');
  assert.equal(srv.rows.has('account/z'), true);
});

test('ressincronização: edição pendente de documento excluído e já coletado não o ressuscita', async () => {
  put('a', { ...acc, name: 'a' });
  put('conta', { ...acc, name: 'conta' });
  await sync();
  srv.online = false;
  await save('account', 'a', { ...acc, name: 'a editado offline' }); // edição: o servidor já conhecia `a`
  await sync();
  srv.online = true;
  put('a', {}, true);
  srv.gc();

  assert.deepEqual(await sync(), { ok: true });
  assert.equal(srv.rows.has('account/a'), false, 'não voltou para o servidor');
  assert.equal(await db.get('account', 'a'), null, 'nem ficou na cópia local');
  assert.equal(await db.pending(), 0);
  const rej = await db.getMeta('rejected');
  assert.deepEqual(rej.map((r) => [r.id, r.action, r.label, r.error]), [['a', 'upsert', 'a editado offline', 'foi excluído em outro aparelho']]);
  assert.deepEqual(await names(), ['conta=conta']);
});

test('ressincronização: criar e depois editar offline continua sendo criação', async () => {
  put('a', { ...acc, name: 'a' });
  await sync();
  srv.online = false;
  await save('account', 'novo', { ...acc, name: 'v1' });
  await save('account', 'novo', { ...acc, name: 'v2' });
  await sync();
  srv.online = true;
  put('a', {}, true);
  srv.gc();
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(srv.rows.get('account/novo').data.name, 'v2');
  assert.equal((await db.getMeta('rejected', [])).length, 0);
});

test('ressincronização: operação enfileirada pelo app antigo (sem a marca) não é enviada nem perdida', async () => {
  put('a', { ...acc, name: 'a' });
  await sync();
  srv.online = false;
  await save('account', 'x', { ...acc, name: 'pode ser novo ou excluído' });
  await sync();
  srv.online = true;
  const idb = await db.openDb(); // fila gravada antes desta versão: sem `create`
  await new Promise((ok, fail) => {
    const t = idb.transaction('outbox', 'readwrite');
    const st = t.objectStore('outbox');
    st.getAll().onsuccess = (e) => e.target.result.forEach(({ create, ...op }) => st.put(op));
    t.oncomplete = ok;
    t.onerror = () => fail(t.error);
  });
  put('a', {}, true);
  srv.gc();

  assert.deepEqual(await sync(), { ok: true });
  assert.equal(srv.rows.has('account/x'), false, 'na dúvida, não recria no servidor');
  assert.equal((await db.get('account', 'x')).name, 'pode ser novo ou excluído', 'e não apaga o que o usuário digitou');
  // sem a marca não dá para afirmar que foi excluído em outro aparelho: a mensagem diz o que fazer
  assert.deepEqual((await db.getMeta('rejected')).map((r) => [r.id, r.error]), [['x', 'não foi enviado; salve de novo para manter']], 'fica como recusado para o usuário decidir');
  await save('account', 'x', { ...acc, name: 'salvo de novo' }); // salvar de novo = recriar
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(srv.rows.get('account/x').data.name, 'salvo de novo');
});

test('ressincronização: recusado que nunca chegou ao servidor continua local', async () => {
  await save('account', 'ruim', { ...acc, name: 'recusado' });
  srv.forced = { ruim: 'rejected' };
  await sync();
  put('a', { ...acc, name: 'a' });
  put('a', {}, true);
  srv.gc();
  assert.deepEqual(await sync(), { ok: true });
  assert.equal((await db.get('account', 'ruim')).name, 'recusado');
  assert.equal((await db.getMeta('rejected')).length, 1);
});

test('replaceAll confere a geração dentro da transação', async () => {
  const g = db.generation();
  await db.wipe();
  await assert.rejects(db.replaceAll([{ kind: 'account', id: 'x', deleted: false, data: acc }], 5, g), /usuário mudou/);
  assert.equal((await db.list('account')).length, 0);
});

test('recusas em lotes diferentes, com marco de GC no servidor: um sync só resolve, sem erro falso', async () => {
  put('a', { ...acc, name: 'a' });
  put('b', { ...acc, name: 'b' });
  put('b', {}, true);
  srv.gc(); // marco = 3
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(await db.getMeta('cursor'), srv.gcRev, 'aparelho em dia');

  // três lotes na fila (200 por lote), com recusa nos dois primeiros
  await db.saveMany(Array.from({ length: 450 }, (_, i) => ({ kind: 'account', id: 'n' + i, data: { ...acc, name: 'n' + i } })));
  srv.forced = { n0: 'rejected', n220: 'rejected' };
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(await db.pending(), 0);
  assert.deepEqual((await db.getMeta('rejected')).map((r) => r.id), ['n0', 'n220']);
  assert.equal(srv.applied.filter((o) => o.id.startsWith('n')).length, 448);
});

test('salvar de novo um recusado é criação (o servidor nunca teve o documento)', async () => {
  await save('account', 'x', acc);
  srv.forced = { x: 'rejected' };
  await sync();
  assert.equal((await db.getMeta('rejected')).length, 1);
  assert.ok(await db.get('account', 'x'), 'a cópia local do recusado continua');
  await save('account', 'x', { ...acc, name: 'corrigido' });
  assert.deepEqual((await db.nextOps(10)).map((o) => [o.id, o.create]), [['x', true]]);
  await save('account', 'x', { ...acc, name: 'de novo' }); // já saiu dos recusados e há cópia local: edição comum
  assert.deepEqual((await db.nextOps(10)).map((o) => o.create), [true, false]);
});

test('requeueAll marca tudo como criação (o servidor restaurado perdeu os documentos)', async () => {
  await save('account', 'a', acc);
  await save('account', 'a', { ...acc, name: 'editado' }); // a 2ª gravação é edição (create: false)
  await sync();
  assert.equal(await db.pending(), 0);
  await db.requeueAll();
  assert.deepEqual((await db.nextOps(10)).map((o) => [o.id, o.create]), [['a', true]]);
});

// ---------- issue #26: conflito por base_rev (o que este aparelho gravou sobre uma versão que já mudou) ----------

// outro aparelho grava direto no servidor
const other = (kind, id, data, deleted = false) => srv.rows.set(kind + '/' + id, { kind, id, rev: ++srv.rev, deleted, data });
const txd = (over = {}) => ({ description: 'Mercado', amount_cents: 1500, notes: '', ...over });
const row = (id) => srv.rows.get('transaction/' + id);
const rejected = () => db.getMeta('rejected', []);
// este aparelho tem `t1` em dia e fica sem rede
async function seeded() {
  other('transaction', 't1', txd());
  assert.deepEqual(await sync(), { ok: true });
  srv.online = false;
  return row('t1').rev;
}

for (const [name, mine, theirs] of [['campos diferentes', { notes: 'do aparelho B' }, { amount_cents: 2000 }], ['o mesmo campo', { amount_cents: 3000 }, { amount_cents: 2000 }]]) {
  test(`#26 dois aparelhos offline editam o mesmo lançamento (${name}): nada some em silêncio e o usuário escolhe`, async () => {
    const base = await seeded();
    await save('transaction', 't1', txd(mine)); // aparelho B, offline
    await sync();
    other('transaction', 't1', txd(theirs)); // aparelho A chegou primeiro
    srv.online = true;
    assert.deepEqual(await sync(), { ok: true });
    assert.equal(await db.pending(), 0);
    assert.deepEqual(row('t1').data, txd(theirs), 'a edição de A não foi sobrescrita');
    assert.deepEqual(srv.applied.length, 0, 'nada deste aparelho foi aplicado');
    const { id, ...local } = await db.get('transaction', 't1');
    assert.deepEqual(local, txd(theirs), 'a cópia local passa a ser a que ficou valendo');
    const rej = await rejected();
    assert.deepEqual(rej.map((r) => [r.kind, r.id, r.action, r.conflict, r.label]), [['transaction', 't1', 'upsert', true, 'Mercado']]);
    assert.deepEqual(rej[0].data, txd(mine), 'a versão deste aparelho fica guardada para o usuário decidir');
    assert.match(rej[0].error, /outro aparelho/);

    // "usar a minha": regrava a versão deste aparelho sobre a atual (`resolve` = é a escolha do usuário no aviso)
    await db.saveMany([{ kind: 'transaction', id: 't1', data: rej[0].data, resolve: true }]);
    assert.deepEqual(await rejected(), [], 'a escolha resolve o aviso');
    assert.deepEqual(await sync(), { ok: true });
    assert.deepEqual(row('t1').data, txd(mine));
    assert.ok(srv.applied[0].base_rev > base, 'a regravação parte do rev atual, não do antigo');
    assert.deepEqual(await rejected(), []);
  });
}

test('#26 "deixar como está": descartar o aviso de conflito mantém a cópia local (que é a do servidor)', async () => {
  await seeded();
  await save('transaction', 't1', txd({ notes: 'B' }));
  other('transaction', 't1', txd({ amount_cents: 2000 }));
  srv.online = true;
  await sync();
  assert.equal((await db.dismissRejectedAt(0)).conflict, true);
  assert.deepEqual(await rejected(), []);
  assert.equal((await db.get('transaction', 't1')).amount_cents, 2000, 'descartar um conflito não apaga o lançamento');
  assert.deepEqual(await sync(), { ok: true });
  assert.equal((await db.get('transaction', 't1')).amount_cents, 2000);
});

test('#26 a mesma edição nos dois aparelhos não é conflito', async () => {
  await seeded();
  await save('transaction', 't1', txd({ amount_cents: 2000 }));
  other('transaction', 't1', txd({ amount_cents: 2000 }));
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), []);
  assert.equal(await db.pending(), 0);
});

test('#26 excluir aqui × editar lá: a exclusão não é aplicada, o item volta e o usuário decide', async () => {
  await seeded();
  await remove('transaction', 't1');
  other('transaction', 't1', txd({ amount_cents: 2000 }));
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(row('t1').deleted, false, 'a edição do outro aparelho não sumiu');
  assert.equal((await db.get('transaction', 't1')).amount_cents, 2000, 'o item volta para a cópia local');
  const rej = await rejected();
  assert.deepEqual(rej.map((r) => [r.id, r.action, r.conflict]), [['t1', 'delete', true]]);
  // "excluir": agora sobre a versão atual
  await db.saveMany([{ kind: 'transaction', id: 't1', remove: true, resolve: true }]);
  assert.deepEqual(await rejected(), []);
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(row('t1').deleted, true);
});

test('#26 editar aqui × excluir lá: continua "foi excluído em outro aparelho"', async () => {
  await seeded();
  await save('transaction', 't1', txd({ notes: 'B' }));
  other('transaction', 't1', {}, true);
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(row('t1').deleted, true, 'a edição não ressuscita o lançamento');
  assert.deepEqual((await rejected()).map((r) => [r.id, r.error, r.conflict]), [['t1', 'foi excluído em outro aparelho', undefined]]);
  assert.equal(await db.get('transaction', 't1'), null);
});

test('#26 edições encadeadas offline do mesmo documento não conflitam entre si', async () => {
  const base = await seeded();
  await save('transaction', 't1', txd({ amount_cents: 1 }));
  await save('transaction', 't1', txd({ amount_cents: 2 }));
  await save('transaction', 't1', txd({ amount_cents: 3 }));
  await save('transaction', 'novo', txd({ description: 'criado' })); // criar, editar e excluir na mesma fila
  await save('transaction', 'novo', txd({ description: 'editado' }));
  await remove('transaction', 'novo');
  await save('transaction', 't2', txd({ description: 'fica' }));
  await save('transaction', 't2', txd({ description: 'fica mesmo' }));
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), []);
  assert.deepEqual(srv.applied.map((o) => o.base_rev), [base, base, base, 0, 0, 0, 0, 0], 'todas partem do rev que o aparelho tinha');
  assert.equal(row('t1').data.amount_cents, 3);
  assert.equal(row('novo').deleted, true);
  assert.equal(row('t2').data.description, 'fica mesmo');
  // depois do envio a cópia local sabe o rev novo: a próxima edição não é conflito, mesmo sem pull
  await save('transaction', 't1', txd({ amount_cents: 4 }));
  assert.equal((await db.nextOps(1))[0].base_rev, row('t1').rev);
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), []);
});

test('#26 fila grande em vários lotes: a cadeia do mesmo documento atravessa os lotes', async () => {
  await seeded();
  await save('transaction', 't1', txd({ amount_cents: 1 }));
  await db.saveMany(Array.from({ length: 250 }, (_, i) => ({ kind: 'account', id: 'n' + i, data: { ...acc, name: 'n' + i } })));
  await save('transaction', 't1', txd({ amount_cents: 2 })); // cai no 2º lote, com a base antiga
  await remove('account', 'n3');
  srv.online = true;
  srv.posts = 0;
  assert.deepEqual(await sync(), { ok: true });
  assert.ok(srv.posts >= 2, 'foram pelo menos dois lotes');
  assert.deepEqual(await rejected(), []);
  assert.equal(row('t1').data.amount_cents, 2);
  assert.equal(srv.rows.get('account/n3').deleted, true);
  const [first, second] = srv.applied.filter((o) => o.id === 't1');
  assert.ok(second.base_rev > first.base_rev, 'a 2ª edição foi enviada com o rev que a 1ª deixou');
});

test('#26 resposta perdida e reenvio: a cadeia continua, inclusive no lote seguinte', async () => {
  await seeded();
  srv.online = true;
  await save('transaction', 't1', txd({ amount_cents: 1 }));
  await db.saveMany(Array.from({ length: 250 }, (_, i) => ({ kind: 'account', id: 'n' + i, data: { ...acc, name: 'n' + i } })));
  srv.loseResponse = true;
  assert.equal((await sync()).ok, false); // o 1º lote foi aplicado; o app não soube
  assert.equal(row('t1').data.amount_cents, 1);
  await save('transaction', 't1', txd({ amount_cents: 2 })); // nova edição, ainda com a base antiga
  srv.loseResponse = false;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), [], 'a própria escrita não é conflito');
  assert.equal(row('t1').data.amount_cents, 2);
  assert.equal(srv.applied.filter((o) => o.id === 't1').length, 2, 'cada edição aplicada uma única vez');
});

test('#26 resposta perdida e outro aparelho edita antes do reenvio: a edição seguinte é conflito, não sobrescreve', async () => {
  await seeded();
  srv.online = true;
  await save('transaction', 't1', txd({ amount_cents: 1 }));
  srv.loseResponse = true;
  await sync();
  srv.loseResponse = false;
  other('transaction', 't1', txd({ notes: 'de A' }));
  await save('transaction', 't1', txd({ amount_cents: 2 }));
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(row('t1').data, txd({ notes: 'de A' }));
  assert.deepEqual((await rejected()).map((r) => [r.id, r.conflict, r.data.amount_cents]), [['t1', true, 2]]);
});

test('#26 ressincronização 409: a edição feita sobre a cópia antiga vira conflito, não sobe com o cursor novo', async () => {
  other('account', 'lixo', acc);
  await seeded();
  await save('transaction', 't1', txd({ notes: 'B, muito tempo offline' }));
  await save('transaction', 't2', txd({ description: 'criado offline' }));
  await sync();
  other('transaction', 't1', txd({ amount_cents: 2000 }));
  other('account', 'lixo', {}, true);
  srv.gc(); // o marco do GC passa do cursor deste aparelho
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(row('t1').data, txd({ amount_cents: 2000 }), 'a edição do outro aparelho fica');
  assert.equal((await db.get('transaction', 't1')).amount_cents, 2000);
  assert.deepEqual((await rejected()).map((r) => [r.id, r.conflict, r.data.notes]), [['t1', true, 'B, muito tempo offline']]);
  assert.equal(row('t2').data.description, 'criado offline', 'o resto da fila segue');
  assert.equal(await db.pending(), 0);
});

test('#26 dois avisos de conflito do mesmo documento viram um, com a última versão deste aparelho', async () => {
  await seeded();
  await save('transaction', 't1', txd({ amount_cents: 1 }));
  await save('transaction', 't1', txd({ amount_cents: 2 }));
  other('transaction', 't1', txd({ notes: 'de A' }));
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual((await rejected()).map((r) => r.data.amount_cents), [2]);
  assert.equal((await db.get('transaction', 't1')).notes, 'de A');
});

test('#26 gravação automática (auto) baseada em versão antiga é descartada sem aviso; `base` vem de quem leu', async () => {
  const base = await seeded();
  other('transaction', 't1', txd({ amount_cents: 2000 }));
  srv.online = true;
  await sync(); // a cópia local já é a nova…
  // …mas a gravação automática foi calculada sobre o que leu antes (corrida ler → gravar): leva a base do que leu
  await db.saveMany([{ kind: 'transaction', id: 't1', data: txd({ notes: 'auto' }), auto: true, base }]);
  assert.equal((await db.nextOps(1))[0].base_rev, base);
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), [], 'sem aviso: não foi o usuário');
  assert.deepEqual(row('t1').data, txd({ amount_cents: 2000 }));
  const { id, ...local } = await db.get('transaction', 't1');
  assert.deepEqual(local, txd({ amount_cents: 2000 }), 'a cópia local volta a ser a do servidor');
});

test('#26 servidor antigo (rollback): o lote é reenviado sem base_rev e a fila não se perde', async () => {
  await seeded();
  await save('transaction', 't1', txd({ notes: 'B' }));
  await save('transaction', 't2', txd());
  srv.online = true;
  srv.old = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), [], 'nada vira recusado');
  assert.equal(await db.pending(), 0);
  assert.deepEqual(srv.applied.map((o) => [o.id, 'base_rev' in o]), [['t1', false], ['t2', false]]);
  assert.equal(row('t1').data.notes, 'B');
  // servidor atualizado de novo: volta a mandar base_rev
  srv.old = false;
  const before = row('t1').rev; // o servidor antigo não devolveu o rev; quem trouxe foi o pull
  await save('transaction', 't1', txd({ notes: 'B2' }));
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(srv.applied.at(-1).base_rev, before);
});

test('#26 a fila gravada por esta versão não leva campo que o app anterior mandaria no push', async () => {
  await seeded();
  await save('transaction', 't1', txd({ notes: 'B' }));
  await remove('transaction', 't1');
  const idb = await db.openDb();
  const ops = await new Promise((ok, fail) => {
    const r = idb.transaction('outbox').objectStore('outbox').getAll();
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
  assert.equal(ops.length, 2);
  // o app anterior tira só seq, create e auto antes de enviar; o servidor anterior recusa qualquer outro campo
  for (const op of ops) assert.deepEqual(Object.keys(op).filter((k) => !['seq', 'create', 'auto', 'op_id', 'kind', 'id', 'action', 'data'].includes(k)), []);
});

test('#26 cópia local gravada pela versão anterior (sem rev): o 1º pull relê tudo e carimba; antes disso vai sem base_rev', async () => {
  other('transaction', 't1', txd());
  other('transaction', 't2', txd());
  await db.applyChanges([...srv.rows.values()].map(({ rev, ...c }) => c), srv.rev); // como o app anterior gravava
  await save('transaction', 't1', txd({ notes: 'editado antes do 1º pull' }));
  assert.equal('base_rev' in (await db.nextOps(1))[0], false, 'sem rev conhecido: caminho antigo');
  const since = [];
  const f = globalThis.fetch;
  globalThis.fetch = (url, init) => (init.method === 'GET' && since.push(new URL(url, 'http://x').searchParams.get('since')), f(url, init));
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(since[0], '0', 'relê desde o início uma vez');
  await save('transaction', 't1', txd({ notes: 'de novo' }));
  await save('transaction', 't2', txd({ notes: 'x' }));
  assert.deepEqual((await db.nextOps(2)).map((o) => o.base_rev), [row('t1').rev, row('t2').rev]);
  since.length = 0;
  assert.deepEqual(await sync(), { ok: true });
  assert.notEqual(since[0], '0', 'depois de carimbado o pull volta a ser incremental');
});

test('#26 cópia sem rev e servidor restaurado de backup: a releitura inicial não esconde a restauração', async () => {
  await save('account', 'a1', acc);
  await sync();
  await db.setMeta('revs', false); // como se a cópia viesse da versão anterior
  await db.setMeta('cursor', 50);
  srv.rows.clear();
  srv.rev = 0;
  srv.seen.clear();
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(srv.rows.has('account/a1'), true, 'a cópia local voltou para o servidor');
});

// ---------- review do PR #38 ----------

const rec = (over = {}) => ({ kind: 'expense', description: 'Aluguel', amount_cents: 1000, account_id: 'a', category_id: null, frequency: 'monthly',
  interval_n: 1, start_date: '2026-01-05', end_date: null, active: true, generated_until: '2027-01-10', ...over });
const rule = () => srv.rows.get('recurrence/r1');
// este aparelho tem a repetição `r1` em dia e fica sem rede
async function seededRule() {
  other('recurrence', 'r1', rec());
  assert.deepEqual(await sync(), { ok: true });
  srv.online = false;
  return rule().rev;
}
const localRule = async () => {
  const { id, ...data } = await db.get('recurrence', 'r1');
  return data;
};
// o push chega, o pull seguinte falha
const noPull = () => {
  const f = globalThis.fetch;
  globalThis.fetch = (url, init) => (init.method === 'POST' ? f(url, init) : Promise.reject(new TypeError('offline')));
};

test('#38 B1 repetição: o servidor só difere da base em generated_until → reenvia sozinho, com a base nova e o maior generated_until', async () => {
  await seededRule();
  await save('recurrence', 'r1', rec({ amount_cents: 1200 }));
  other('recurrence', 'r1', rec({ generated_until: '2027-02-10' })); // o outro aparelho só estendeu
  const theirs = rule().rev;
  srv.online = true;
  srv.posts = 0;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), [], 'ninguém mexeu na repetição: sem aviso');
  assert.equal(await db.pending(), 0);
  assert.deepEqual(rule().data, rec({ amount_cents: 1200, generated_until: '2027-02-10' }));
  assert.deepEqual(srv.applied.map((o) => o.base_rev), [theirs], 'aplicada uma vez, sobre a versão do outro aparelho');
  assert.equal(srv.posts, 2, 'um reenvio só');
  assert.deepEqual(await localRule(), rec({ amount_cents: 1200, generated_until: '2027-02-10' }));
  assert.deepEqual(await db.getMeta('merged'), { r1: rec() }, 'a base fica guardada para o app completar a ação depois do pull');
  assert.deepEqual(await db.getMeta('basedocs'), {});
  await db.dropMerged(['r1']);
  assert.deepEqual(await db.getMeta('merged'), {});
});

test('#38 B1 repetição: o outro aparelho mudou outro campo → aviso normal, sem reenvio', async () => {
  await seededRule();
  await save('recurrence', 'r1', rec({ amount_cents: 1200 }));
  other('recurrence', 'r1', rec({ description: 'de lá', generated_until: '2027-02-10' }));
  srv.online = true;
  srv.posts = 0;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual((await rejected()).map((r) => [r.id, r.conflict, r.partial, r.data.amount_cents]), [['r1', true, undefined, 1200]]);
  assert.equal(srv.posts, 1);
  assert.deepEqual(rule().data, rec({ description: 'de lá', generated_until: '2027-02-10' }));
  assert.deepEqual(await localRule(), rule().data);
  assert.equal(await db.getMeta('merged', null), null);
});

test('#38 B1 repetição: extensão offline deste aparelho e duas edições seguidas partem da mesma versão e seguem juntas', async () => {
  const base = await seededRule();
  await db.saveMany([{ kind: 'recurrence', id: 'r1', data: rec({ generated_until: '2027-01-20' }), auto: true, base }]); // estendeu sem rede
  await save('recurrence', 'r1', rec({ amount_cents: 1200, generated_until: '2027-01-20' }));
  await save('recurrence', 'r1', rec({ amount_cents: 1200, description: 'Novo', generated_until: '2027-01-20' }));
  other('recurrence', 'r1', rec({ generated_until: '2027-02-10' }));
  srv.online = true;
  noPull(); // sem o pull, a cópia local é só o que o envio deixou
  assert.equal((await sync()).ok, false);
  assert.deepEqual(await rejected(), []);
  assert.equal(await db.pending(), 0);
  const final = rec({ amount_cents: 1200, description: 'Novo', generated_until: '2027-02-10' });
  assert.deepEqual(rule().data, final);
  assert.deepEqual(await localRule(), final, 'a extensão descartada não trocou a cópia local pela do servidor');
  assert.deepEqual(srv.applied.map((o) => o.data.generated_until), ['2027-02-10', '2027-02-10'], 'nenhuma das duas faz o generated_until recuar');
});

test('#38 B1 repetição: a edição mudou o ritmo → vale o generated_until dela (é o da sequência nova)', async () => {
  await seededRule();
  await save('recurrence', 'r1', rec({ start_date: '2026-01-10', generated_until: '2027-01-12' }));
  other('recurrence', 'r1', rec({ generated_until: '2027-02-10' }));
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), []);
  assert.deepEqual(rule().data, rec({ start_date: '2026-01-10', generated_until: '2027-01-12' }));
});

test('#38 B1 repetição: edição e depois a volta ao que o servidor tem → fica como está lá, a primeira não é reenviada por cima', async () => {
  await seededRule();
  await save('recurrence', 'r1', rec({ amount_cents: 1200 }));
  await save('recurrence', 'r1', rec({ generated_until: '2027-02-10' }));
  other('recurrence', 'r1', rec({ generated_until: '2027-02-10' }));
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), []);
  assert.equal(await db.pending(), 0);
  assert.deepEqual(srv.applied, []);
  assert.deepEqual(rule().data, rec({ generated_until: '2027-02-10' }));
  assert.deepEqual(await localRule(), rec({ generated_until: '2027-02-10' }));
  assert.equal(await db.getMeta('merged', null), null, 'nada foi reenviado: não há ação para completar depois do pull');
});

test('#38 I3 salvar o item por outra tela não apaga o aviso de conflito; a edição nova entra normalmente', async () => {
  await seeded();
  await save('transaction', 't1', txd({ notes: 'B' }));
  other('transaction', 't1', txd({ amount_cents: 2000 }));
  srv.online = true;
  noPull();
  assert.equal((await sync()).ok, false);
  assert.equal((await db.listRev('transaction'))[0][1], row('t1').rev, 'no `stale` a cópia local fica com o rev da versão do servidor');
  await save('transaction', 't1', txd({ amount_cents: 2000, notes: 'outra tela' }));
  const [op] = await db.nextOps(1);
  assert.deepEqual([op.create, op.base_rev], [false, row('t1').rev], 'não é criação, e parte da versão que ficou valendo');
  assert.deepEqual((await rejected()).map((r) => [r.conflict, r.data.notes]), [[true, 'B']], 'o aviso (e a versão guardada) continua');
  await sync();
  assert.equal(row('t1').data.notes, 'outra tela');
  assert.equal((await rejected()).length, 1, 'só sai por escolha do usuário');
  await db.saveMany([{ kind: 'transaction', id: 't1', data: txd({ notes: 'auto' }), auto: true, resolve: true }]);
  assert.equal((await rejected()).length, 1, 'gravação automática nunca tira aviso');
  await db.dismissRejectedAt(0);
  assert.deepEqual(await rejected(), []);
});

test('#38 o ack grava o rev na cópia local: sem o pull seguinte, a próxima edição não conflita com a própria escrita', async () => {
  await seeded();
  srv.online = true;
  noPull();
  await save('transaction', 't1', txd({ amount_cents: 1 }));
  assert.equal((await sync()).ok, false, 'o push chegou; o pull falhou');
  assert.equal(row('t1').data.amount_cents, 1);
  assert.equal((await db.listRev('transaction'))[0][1], row('t1').rev);
  await save('transaction', 't1', txd({ amount_cents: 2 }));
  await sync();
  assert.deepEqual(await rejected(), []);
  assert.equal(row('t1').data.amount_cents, 2);
});

test('#38 settle: o rev do ack vira a base das operações seguintes do documento; sem rev (servidor anterior) a base é apagada', async () => {
  await db.applyChanges([{ kind: 'transaction', id: 't1', rev: 3, deleted: false, data: txd() }], 3);
  for (const n of [1, 2, 3]) await db.save('transaction', 't1', txd({ amount_cents: n }));
  const [a, b] = await db.nextOps(10);
  assert.deepEqual((await db.nextOps(10)).map((o) => o.base_rev), [3, 3, 3]);
  await db.settle({ ack: [a.seq], acked: [{ kind: 'transaction', id: 't1', seq: a.seq, rev: 9 }] });
  assert.deepEqual((await db.nextOps(10)).map((o) => o.base_rev), [9, 9]);
  assert.equal((await db.listRev('transaction'))[0][1], 9);
  await db.settle({ ack: [b.seq], acked: [{ kind: 'transaction', id: 't1', seq: b.seq, rev: undefined }] });
  assert.deepEqual((await db.nextOps(10)).map((o) => 'base_rev' in o), [false], 'rev desconhecido: vai sem base_rev');
  assert.equal((await db.listRev('transaction'))[0][1], undefined);
  assert.deepEqual(Object.keys(await db.getMeta('bases')), [], 'a base de quem saiu da fila não fica para trás');
});

test('#38 replaceAll grava o rev de cada documento; resetLocal limpa as bases', async () => {
  await db.replaceAll([{ kind: 'transaction', id: 't1', rev: 5, deleted: false, data: txd() }, { kind: 'recurrence', id: 'r1', rev: 6, deleted: false, data: rec() }], 6);
  assert.equal((await db.listRev('transaction'))[0][1], 5);
  await db.save('transaction', 't1', txd({ notes: 'x' }));
  await db.save('recurrence', 'r1', rec({ amount_cents: 1 }));
  assert.deepEqual((await db.nextOps(10)).map((o) => [o.base_rev, !!o.base]), [[5, false], [6, true]]);
  await db.setMeta('merged', { r1: rec() });
  await db.resetLocal();
  for (const k of ['bases', 'basedocs', 'merged']) assert.equal(await db.getMeta(k), null, k);
});

test('#38 servidor falso como o real: excluir o que não existe ou já foi excluído não grava nada; base_rev negativo é recusado', async () => {
  await db.applyChanges([{ kind: 'transaction', id: 'fantasma', rev: 1, deleted: false, data: txd() }], 0);
  await remove('transaction', 'fantasma');
  assert.deepEqual(await sync(), { ok: true });
  assert.equal(srv.rows.has('transaction/fantasma'), false);
  assert.equal(srv.rev, 0);
  await db.saveMany([{ kind: 'transaction', id: 't9', data: txd(), base: -1 }]);
  await sync();
  assert.deepEqual((await rejected()).map((r) => [r.id, r.error]), [['t9', 'base_rev inválido']]);
});

// ---------- re-review do PR #38 ----------

// N5: conflito VERDADEIRO nunca é resolvido sozinho, seja qual for o campo que o outro aparelho mudou.
for (const [nome, theirs] of [['mudou o valor', { amount_cents: 999 }], ['mudou a data final', { end_date: '2026-12-31' }], ['encerrou', { active: false }],
  ['gravou um campo que só a versão do servidor tem', { extra: 'x' }]]) {
  test(`#38 N5 repetição: o outro aparelho ${nome} e estendeu → aviso, nunca reenvio sozinho`, async () => {
    await seededRule();
    await save('recurrence', 'r1', rec({ description: 'daqui' }));
    other('recurrence', 'r1', rec({ ...theirs, generated_until: '2027-02-10' }));
    srv.online = true;
    srv.posts = 0;
    assert.deepEqual(await sync(), { ok: true });
    assert.deepEqual((await rejected()).map((r) => [r.id, r.conflict, r.data.description]), [['r1', true, 'daqui']]);
    assert.equal(srv.posts, 1, 'sem reenvio');
    assert.deepEqual(srv.applied, []);
    assert.deepEqual(rule().data, rec({ ...theirs, generated_until: '2027-02-10' }), 'a versão de lá não foi sobrescrita');
    assert.deepEqual(await localRule(), rule().data);
    assert.equal(await db.getMeta('merged', null), null);
    assert.equal(await db.pending(), 0);
  });
}

test('#38 N5 repetição reenviada: o aviso de uma edição anterior dela, no mesmo lote, não fica (vale a última palavra do usuário)', async () => {
  await seededRule();
  await save('recurrence', 'r1', rec({ amount_cents: 1200 }));
  await save('recurrence', 'r1', rec({ amount_cents: 1200, description: 'Novo' }));
  // o outro aparelho fez a mesma mudança de valor e estendeu: a 1ª edição é conflito verdadeiro; a 2ª partiu de um
  // documento que só difere do servidor em generated_until, e é reenviada
  other('recurrence', 'r1', rec({ amount_cents: 1200, generated_until: '2027-02-10' }));
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), []);
  assert.equal(await db.pending(), 0);
  assert.deepEqual(rule().data, rec({ amount_cents: 1200, description: 'Novo', generated_until: '2027-02-10' }));
  assert.deepEqual(await localRule(), rule().data);
});

test('#38 N3 exclusão automática (auto) baseada em versão antiga é descartada sem aviso, e a marca não vai no push', async () => {
  const base = await seeded();
  other('transaction', 't1', txd({ amount_cents: 2000 }));
  await db.saveMany([{ kind: 'transaction', id: 't1', remove: true, auto: true, base }]);
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), [], 'sem aviso: não foi o usuário');
  assert.equal(row('t1').deleted, false);
  assert.equal((await db.get('transaction', 't1')).amount_cents, 2000, 'a cópia local volta a ser a do servidor');
});

test('#38 N2 a base guardada da edição leva o generated_until da última versão vinda do servidor, não o da extensão sem rede', async () => {
  const base = await seededRule();
  await db.saveMany([{ kind: 'recurrence', id: 'r1', data: rec({ generated_until: '2027-01-20' }), auto: true, base }]); // estendeu sem rede
  await save('recurrence', 'r1', rec({ amount_cents: 1200, generated_until: '2027-01-20' }));
  await save('recurrence', 'r1', rec({ amount_cents: 1300, generated_until: '2027-01-20' }));
  assert.deepEqual((await db.nextOps(10)).map((o) => o.base?.data.generated_until), [undefined, '2027-01-10', '2027-01-10']);
  other('recurrence', 'r1', rec({ generated_until: '2027-02-10' }));
  srv.online = true;
  assert.deepEqual(await sync(), { ok: true });
  assert.deepEqual(await rejected(), []);
  assert.deepEqual(await db.getMeta('merged'), { r1: rec() }, 'o corte do acerto pós-pull é o que o servidor tinha');
  // a versão do servidor chegou pelo pull: a próxima edição parte do generated_until dela
  await save('recurrence', 'r1', rec({ amount_cents: 1400, generated_until: '2027-02-10' }));
  assert.equal((await db.nextOps(10))[0].base.data.generated_until, '2027-02-10');
});

test('#38 replaceAll: operação que sai da fila não deixa base para trás em meta.bases/basedocs', async () => {
  const c = (kind, id, rev, data) => ({ kind, id, rev, deleted: false, data });
  await db.applyChanges([c('recurrence', 'r1', 3, rec()), c('recurrence', 'r2', 4, rec()), c('transaction', 't1', 5, txd())], 5);
  await db.save('recurrence', 'r1', rec({ amount_cents: 1 })); // sai: o servidor não tem mais r1
  await db.saveMany([{ kind: 'recurrence', id: 'r2', data: rec({ generated_until: '2027-03-01' }), auto: true }]); // sai: extensão automática
  await db.save('transaction', 't1', txd({ notes: 'fica' }));
  assert.equal(Object.keys(await db.getMeta('bases')).length, 3);
  assert.equal(Object.keys(await db.getMeta('basedocs')).length, 1);
  await db.replaceAll([c('recurrence', 'r2', 9, rec()), c('transaction', 't1', 5, txd())], 9);
  const left = (await db.nextOps(10)).map((o) => [o.id, String(o.seq)]);
  assert.deepEqual(left.map(([id]) => id), ['t1']);
  assert.deepEqual(Object.keys(await db.getMeta('bases')), left.map(([, seq]) => seq));
  assert.deepEqual(await db.getMeta('basedocs'), {});
});
