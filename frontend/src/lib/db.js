// Cópia local dos dados (IndexedDB) + fila de envio (outbox).
// `save`/`remove` gravam o dado E a operação na MESMA transação: nunca existe uma sem a outra.
import { uuidv7 } from './uuid.js';

let dbp = null;

export function openDb(name = 'financas') {
  if (dbp) return dbp;
  const p = new Promise((ok, fail) => {
    const req = indexedDB.open(name, 1);
    let blocked = false;
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('entities', { keyPath: ['kind', 'id'] }).createIndex('kind', 'kind');
      db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
      db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const db = req.result;
      if (blocked) return db.close(); // já falhamos para quem esperava; não deixa conexão pendurada
      // Outra aba/versão quer atualizar o banco: solta a conexão e esquece-a (a próxima chamada reabre).
      db.onversionchange = () => {
        db.close();
        if (dbp === p) dbp = null;
      };
      ok(db);
    };
    req.onerror = () => fail(req.error);
    req.onblocked = () => {
      blocked = true;
      fail(new Error('Feche as outras abas do app para atualizar o armazenamento local.'));
    };
  });
  dbp = p;
  // Promise rejeitada não fica guardada para sempre: a próxima chamada tenta de novo.
  p.catch(() => { if (dbp === p) dbp = null; });
  return p;
}

// Só para testes: fecha e esquece a conexão atual.
export async function closeDb() {
  if (dbp) (await dbp).close();
  dbp = null;
}

const wrap = (req) =>
  new Promise((ok, fail) => {
    req.onsuccess = () => ok(req.result);
    req.onerror = () => fail(req.error);
  });

// Roda fn(stores) numa transação e resolve quando ela COMMITA.
async function tx(names, mode, fn) {
  const db = await openDb();
  return new Promise((ok, fail) => {
    const t = db.transaction(names, mode);
    let out;
    t.oncomplete = () => ok(out);
    t.onerror = () => fail(t.error);
    t.onabort = () => fail(t.error);
    // erro em fn (síncrono ou promise rejeitada): aborta, para nunca commitar escrita parcial
    const bail = (e) => {
      try {
        t.abort();
      } catch {}
      fail(e);
    };
    try {
      Promise.resolve(fn(Object.fromEntries(names.map((n) => [n, t.objectStore(n)])))).then((v) => (out = v), bail);
    } catch (e) {
      bail(e);
    }
  });
}

const flat = (r) => ({ id: r.id, ...r.data });

export async function list(kind) {
  const rows = await tx(['entities'], 'readonly', (s) => wrap(s.entities.index('kind').getAll(kind)));
  return rows.map(flat);
}

export async function get(kind, id) {
  const r = await tx(['entities'], 'readonly', (s) => wrap(s.entities.get([kind, id])));
  return r ? flat(r) : null;
}

// Como `list`, em pares [documento, rev]: para quem lê agora e grava depois passar a `saveMany` a base do que leu.
export const listRev = async (kind) => (await tx(['entities'], 'readonly', (s) => wrap(s.entities.index('kind').getAll(kind)))).map((r) => [flat(r), r.rev]);

// Detecção de conflito (issue #26). Cada documento local guarda `rev`: o rev do servidor de que a cópia descende
// (0 = criado aqui e ainda não enviado; ausente = gravado pela versão anterior do app, rev desconhecido).
// Cada operação da fila parte de um rev (a "base"), que vai no push como `base_rev`. As bases ficam em `meta`
// (`bases`: seq → rev), FORA do registro da operação: a versão anterior do app manda no push todo campo da operação que
// não conhece e o servidor daquela versão recusa campo desconhecido; assim, depois de um rollback, a fila gravada por
// esta versão continua enviável. Sem base conhecida a operação vai sem `base_rev` e vale a regra antiga do servidor.
const getBases = async (meta) => (await wrap(meta.get('bases')))?.value ?? {};
// B1 do review do PR #38. Edição do USUÁRIO numa repetição guarda também, em `meta.basedocs` (seq → { data, multi }), o
// documento sobre o qual ela foi feita: é com ele que o envio descobre o conflito falso (o servidor só difere da base em
// `generated_until`, porque outro aparelho estendeu a repetição; ver sync.js `push`). O `generated_until` guardado é o
// da última versão vinda do servidor (`sgu`, ver saveMany): é o corte do acerto pós-pull (app.sweepMerged). `multi`: a ação
// gravou outros documentos junto (o aviso de conflito verdadeiro diz que a mudança ficou incompleta). Fora da operação, como `bases`.
const getDocs = async (meta) => (await wrap(meta.get('basedocs')))?.value ?? {};
const RHYTHM = ['frequency', 'interval_n', 'start_date'];

// Cria ou substitui o documento inteiro. `data` não leva o id.
export const save = (kind, id, data) => saveMany([{ kind, id, data }]);

export const remove = (kind, id) => saveMany([{ kind, id, remove: true }]);

// Gravar de novo um item recusado é "corrigir": sai da lista de recusados (se o servidor recusar outra vez, volta).
// Só gravação do usuário: a extensão automática das recorrências não pode apagar um aviso de conflito que ele ainda não viu.
// Aviso de conflito guarda a única cópia da versão deste aparelho: só sai quando o usuário escolhe (item com `resolve`,
// ver app.keepMine/dismissRejected, ou dismissRejectedAt). Salvar o item por outra tela grava normalmente e o aviso fica.
async function forgetRejected(meta, items) {
  const list = (await wrap(meta.get('rejected')))?.value ?? [];
  const keep = list.filter((r) => !items.some((i) => !i.auto && i.kind === r.kind && i.id === r.id && (!r.conflict || i.resolve)));
  if (keep.length !== list.length) meta.put({ key: 'rejected', value: keep });
}

// Várias gravações numa transação só (tudo ou nada). item = {kind,id,data} ou {kind,id,remove:true}.
// `auto: true` no item = gravação que o app fez sozinho (extensão das recorrências), não o usuário: ver replaceAll.
// `base` no item = rev da versão que quem chama leu (ver listRev); sem ele vale o rev da cópia local neste instante.
// `resolve: true` no item = é a escolha do usuário num aviso de conflito: o aviso sai na mesma transação (ver forgetRejected).
export function saveMany(items) {
  return tx(['entities', 'outbox', 'meta'], 'readwrite', async (s) => {
    const rej = (await wrap(s.meta.get('rejected')))?.value ?? [];
    const bases = await getBases(s.meta);
    const docs = await getDocs(s.meta);
    for (const item of items) {
      const { kind, id, data, remove: del, auto } = item;
      const cur = await wrap(s.entities.get([kind, id]));
      const rev = 'base' in item ? item.base : cur ? cur.rev : 0;
      // N2 do re-review do PR #38. `sgu`: o `generated_until` da última versão desta repetição vinda do SERVIDOR. Toda
      // gravação local o leva adiante (a extensão sem rede muda o `generated_until` da cópia, mas não o que o servidor
      // tinha); quem grava a versão do servidor (pull, `stale`) grava sem o campo, e aí vale o do próprio documento.
      const sgu = kind === 'recurrence' && cur ? ('sgu' in cur ? cur.sgu : cur.data.generated_until ?? null) : undefined;
      let op;
      if (del) {
        s.entities.delete([kind, id]);
        op = { op_id: uuidv7(), kind, id, action: 'delete', ...(auto && { auto }) };
      } else {
        // create: o servidor nunca teve este documento (não havia cópia local, ou o envio anterior foi recusado).
        // Marca só local (não vai no push); replaceAll usa para não recriar o que foi excluído em outro aparelho.
        // Aviso de conflito não conta: nele a cópia local é a do servidor.
        const create = !cur || rej.some((r) => !r.conflict && r.action === 'upsert' && r.kind === kind && r.id === id);
        s.entities.put({ kind, id, data, rev, ...(sgu !== undefined && { sgu }) });
        op = { op_id: uuidv7(), kind, id, action: 'upsert', data, create, ...(auto && { auto }) };
      }
      const seq = await wrap(s.outbox.add(op));
      if (rev !== undefined) bases[seq] = rev;
      // `ext` (issue #39): este aparelho já tinha estendido a repetição por conta própria (o `generated_until` da cópia
      // local não é o da última versão vinda do servidor). Marca só local, como o resto de `basedocs`. Ver settle.
      if (!del && !auto && kind === 'recurrence' && cur && rev !== undefined) docs[seq] = { data: { ...cur.data, generated_until: sgu }, multi: items.length > 1, ...(sgu !== (cur.data.generated_until ?? null) && { ext: true }) };
    }
    s.meta.put({ key: 'bases', value: bases });
    s.meta.put({ key: 'basedocs', value: docs });
    await forgetRejected(s.meta, items);
  });
}

// Descarta só a cópia local (sem enviar nada): usado quando o servidor recusa ou já tem o item.
export const dropLocal = (kind, id) => tx(['entities'], 'readwrite', (s) => s.entities.delete([kind, id]));

// Alterações que ainda não chegaram ao servidor: na fila ou recusadas (as recusadas também se perdem num wipe).
export const unsent = async () => (await pending()) + (await getMeta('rejected', [])).length;

// Resposta do servidor ao lote, numa transação só (tira da fila, registra recusados, descarta cópias, zera cursor):
// uma queda no meio nunca deixa recusado duplicado nem fila fora de sincronia com o que foi registrado.
// `acked` (em ordem de fila): [{kind,id,seq,rev}] das operações que o servidor aplicou; `rev` é o do documento depois
// dela. A cópia local e as operações seguintes do MESMO documento passam a partir desse rev (edições encadeadas).
// `rev` ausente (servidor anterior à #26) apaga a base: o rev ficou desconhecido e as seguintes vão sem `base_rev`.
// `stale`: [{kind,id,rev,data}] das operações baseadas em versão antiga: a cópia local vira a versão do servidor
// (as operações seguintes do documento NÃO mudam de base: partem da mesma versão antiga e também são conflito).
// Aviso de conflito (`conflict` em `rejected`): fica um por documento, com a última versão deste aparelho.
// `keep` (em ordem de fila): [{kind,id,seq,rev,data}] das edições de repetição em conflito FALSO (B1 do review do PR #38;
// `rev`/`data` são a versão do servidor). Ficam na fila e são reenviadas uma vez: elas e as operações seguintes do mesmo
// documento passam a partir do rev do servidor, com o maior `generated_until` (o que o outro aparelho gerou não é gerado
// de novo). Se a edição mudou o ritmo, vale o `generated_until` dela: é o da sequência nova. A cópia local segue sendo a do
// usuário. `meta.merged` (id → documento-base) fica para o app completar a ação depois do pull (app.sweepMerged).
// `lost` (issue #41): [{id,data}] das ocorrências que este aparelho gerou sozinho e voltaram `conflict` (outro aparelho
// gerou a mesma data, com outro id; a cópia daqui é descartada). Se há na fila (neste lote ou nos próximos) operação do
// USUÁRIO sobre uma delas, o resultado final dele fica em `meta.lost` (id → { base: a ocorrência como foi gerada,
// data: como ele a deixou, ou null se excluiu }) para o app aplicar na que ficou depois do pull (app.sweepLost). Sem
// operação do usuário nada é guardado: é só uma duplicata. Marca local, como `merged`: não vai no push nem em documento.
export function settle({ ack: seqs, rejected = [], drop = [], resetCursor = false, acked = [], stale = [], keep = [], lost = [] }, g) {
  return tx(['entities', 'outbox', 'meta'], 'readwrite', async (s) => {
    checkGen(g);
    const bases = await getBases(s.meta);
    const docs = await getDocs(s.meta);
    const ops = acked.length || keep.length || lost.length ? await wrap(s.outbox.getAll()) : [];
    if (lost.length) {
      const all = (await wrap(s.meta.get('lost')))?.value ?? {};
      for (const l of lost) {
        const last = ops.filter((o) => !o.auto && o.kind === 'transaction' && o.id === l.id).at(-1);
        if (last) all[l.id] = { base: l.data, data: last.action === 'delete' ? null : last.data };
      }
      if (Object.keys(all).length) s.meta.put({ key: 'lost', value: all });
    }
    const merged = (await wrap(s.meta.get('merged')))?.value ?? {};
    if (acked.length) {
      for (const a of acked) {
        // Issue #39. Edição de repetição confirmada (sem `stale`) num aparelho que já a tinha estendido sozinho: se outro
        // aparelho gerou as mesmas datas no mesmo dia, a regravação automática daqui chegou igual à do servidor e não houve
        // conflito nenhum, mas as ocorrências de lá (as daqui voltam `conflict` e são descartadas) não receberam a ação.
        // Fica em `merged` para o app completar depois do pull, como no conflito falso. `had`: os lançamentos que este
        // aparelho já tinha depois do corte; a ação já passou por eles e o acerto não toca neles (aparelho só: não faz nada).
        if (a.kind === 'recurrence' && docs[a.seq]?.ext && !merged[a.id]) {
          const base = docs[a.seq].data;
          const had = (await wrap(s.entities.index('kind').getAll('transaction'))).filter((r) => r.data.recurrence_id === a.id && r.data.date > (base.generated_until ?? '')).map((r) => r.id);
          merged[a.id] = { ...base, had };
        }
        for (const o of ops) if (o.seq > a.seq && o.kind === a.kind && o.id === a.id) a.rev === undefined ? delete bases[o.seq] : (bases[o.seq] = a.rev);
        const cur = await wrap(s.entities.get([a.kind, a.id]));
        if (cur) s.entities.put({ ...cur, rev: a.rev });
      }
    }
    stale.forEach(({ kind, id, rev, data }) => s.entities.put({ kind, id, data, rev }));
    if (keep.length) {
      const first = new Set();
      for (const k of keep) {
        if (docs[k.seq]?.data) merged[k.id] ??= docs[k.seq].data;
        if (docs[k.seq]) docs[k.seq] = { multi: docs[k.seq].multi }; // sem a base: se voltar `stale` de novo, é aviso
        if (first.has(k.id)) continue;
        first.add(k.id);
        const later = (d) => (RHYTHM.every((f) => d[f] === k.data[f]) && (d.generated_until ?? '') < (k.data.generated_until ?? '') ? { ...d, generated_until: k.data.generated_until } : d);
        for (const o of ops) {
          if (o.seq < k.seq || o.kind !== k.kind || o.id !== k.id) continue;
          bases[o.seq] = k.rev;
          if (o.action === 'upsert') s.outbox.put({ ...o, data: later(o.data) });
        }
        const cur = await wrap(s.entities.get([k.kind, k.id]));
        if (cur) s.entities.put({ ...cur, data: later(cur.data), rev: k.rev });
      }
    }
    if (Object.keys(merged).length) s.meta.put({ key: 'merged', value: merged });
    seqs.forEach((q) => (s.outbox.delete(q), delete bases[q], delete docs[q]));
    s.meta.put({ key: 'bases', value: bases });
    s.meta.put({ key: 'basedocs', value: docs });
    drop.forEach(([kind, id]) => s.entities.delete([kind, id]));
    if (rejected.length) {
      const all = [...((await wrap(s.meta.get('rejected')))?.value ?? []), ...rejected];
      const newer = (r, i) => all.some((x, j) => j > i && x.conflict && x.kind === r.kind && x.id === r.id);
      // `partial` (a ação gravou outros documentos) vale se qualquer uma das versões do aviso tinha
      const partial = (r) => all.some((x) => x.conflict && x.partial && x.kind === r.kind && x.id === r.id);
      s.meta.put({ key: 'rejected', value: all.filter((r, i) => !r.conflict || !newer(r, i)).map((r) => (r.conflict && !r.partial && partial(r) ? { ...r, partial: true } : r)) });
    }
    if (resetCursor) s.meta.put({ key: 'cursor', value: 0 });
  });
}

// Descarta o i-ésimo recusado (lê, remove e regrava na MESMA transação: um push simultâneo não perde entrada).
export function dismissRejectedAt(i) {
  return tx(['entities', 'meta'], 'readwrite', async (s) => {
    const list = (await wrap(s.meta.get('rejected')))?.value ?? [];
    const [r] = list.splice(i, 1);
    s.meta.put({ key: 'rejected', value: list });
    // a cópia local nunca chegou ao servidor (num conflito ela JÁ é a do servidor: fica)
    if (r?.action === 'upsert' && !r.conflict) s.entities.delete([r.kind, r.id]);
    s.meta.put({ key: 'cursor', value: 0 }); // o próximo pull reconcilia com o que o servidor tem
    return r;
  });
}

export const pending = () => tx(['outbox'], 'readonly', (s) => wrap(s.outbox.count()));

// As operações saem com `base_rev` (quando há base conhecida) e `base` (ver getDocs): é só em memória, para o push.
export const nextOps = (n) =>
  tx(['outbox', 'meta'], 'readonly', async (s) => {
    const ops = await wrap(s.outbox.getAll(null, n));
    const bases = await getBases(s.meta);
    const docs = await getDocs(s.meta);
    return ops.map((o) => ({ ...o, ...(o.seq in bases && { base_rev: bases[o.seq] }), ...(docs[o.seq] && { base: docs[o.seq] }) }));
  });

// Tira de `meta.merged` as repetições cuja ação o app já completou (app.sweepMerged).
export const dropMerged = (ids) =>
  tx(['meta'], 'readwrite', async (s) => {
    const merged = (await wrap(s.meta.get('merged')))?.value ?? {};
    ids.forEach((id) => delete merged[id]);
    s.meta.put({ key: 'merged', value: merged });
  });

// Fecha o acerto da issue #41 (app.sweepLost) numa transação só: as ocorrências saem de `meta.lost` e os avisos de
// conflito entram (um por documento, como em settle). Uma queda no meio não repete aviso nem perde a ação.
export const dropLost = (ids, notices = []) =>
  tx(['meta'], 'readwrite', async (s) => {
    const lost = (await wrap(s.meta.get('lost')))?.value ?? {};
    ids.forEach((id) => delete lost[id]);
    s.meta.put({ key: 'lost', value: lost });
    if (!notices.length) return;
    const list = (await wrap(s.meta.get('rejected')))?.value ?? [];
    s.meta.put({ key: 'rejected', value: [...list.filter((r) => !r.conflict || !notices.some((n) => n.kind === r.kind && n.id === r.id)), ...notices] });
  });

export async function getMeta(key, dflt = null) {
  const r = await tx(['meta'], 'readonly', (s) => wrap(s.meta.get(key)));
  return r ? r.value : dflt;
}

export const setMeta = (key, value) => tx(['meta'], 'readwrite', (s) => s.meta.put({ key, value }));

// Aplica o pull. Itens com alteração local ainda não enviada NÃO são sobrescritos:
// a versão do usuário vai para o servidor no próximo envio e volta no pull seguinte.
// Item na fila também mantém o `rev` antigo: é a base em que a edição foi feita, e é com ela que o servidor decide
// se houve conflito. `stamped`: esta é a última página de um pull; a cópia local inteira já tem `rev` (ver sync.pull).
export function applyChanges(changes, cursor, g, stamped) {
  return tx(['entities', 'outbox', 'meta'], 'readwrite', async (s) => {
    checkGen(g); // a geração é conferida DENTRO da transação: um wipe entre o fetch e aqui aborta tudo
    const queued = new Set((await wrap(s.outbox.getAll())).map((o) => o.kind + '/' + o.id));
    for (const c of changes) {
      if (queued.has(c.kind + '/' + c.id)) continue;
      if (c.deleted) s.entities.delete([c.kind, c.id]);
      else s.entities.put({ kind: c.kind, id: c.id, data: c.data, rev: c.rev });
    }
    s.meta.put({ key: 'cursor', value: cursor });
    if (stamped) s.meta.put({ key: 'revs', value: true });
  });
}

// Ressincronização completa: o servidor já descartou exclusões que esta cópia não viu (GC de tombstones), então o
// pull incremental não serve. `changes` é a leitura inteira do servidor; a cópia local passa a ser esse estado
// MAIS a fila pendente, que não é tocada (como em applyChanges, item na fila não é sobrescrito).
// Exceção: upsert na fila de um documento que o servidor não tem e que não é criação editaria algo já excluído.
// Enviá-lo recriaria o documento; ele sai da fila e vira "recusado" (mesmo destino do `gone` no push).
// Outra exceção (issue #29): a extensão automática das recorrências (marca `auto`) foi feita sobre a cópia que está
// sendo trocada, e subiria com o cursor NOVO, sem a proteção de cópia antiga do servidor: reabriria uma regra encerrada
// em outro aparelho. Para regra que o servidor tem, vale a dele: saem da fila a regravação automática e as ocorrências
// que ela gerou; o app estende de novo depois do sync, sobre a regra do servidor. Nada que o usuário gravou sai: se há
// na fila qualquer operação não automática da regra, ela e suas ocorrências ficam; ocorrência que o usuário tocou fica.
// ponytail: fila gravada por versão anterior do app não tem a marca e segue como antes.
// O que fica na fila mantém a base (`meta.bases`) e a cópia local com o `rev` antigo: o reenvio é julgado pelo rev que
// este aparelho realmente tinha, e não pelo cursor novo (issue #26): edição do usuário sobre a cópia trocada vira conflito.
export function replaceAll(changes, cursor, g) {
  return tx(['entities', 'outbox', 'meta'], 'readwrite', async (s) => {
    checkGen(g);
    const key = (o) => o.kind + '/' + o.id;
    const server = new Map(changes.map((c) => [key(c), c])); // páginas em ordem de rev: a última versão vence
    const alive = new Set([...server.values()].filter((c) => !c.deleted).map(key)); // existe no servidor (ou vai existir, pela fila)
    const list = (await wrap(s.meta.get('rejected')))?.value ?? [];
    const queued = new Set();
    const parked = new Set(list.filter((r) => r.action === 'upsert' && !r.conflict).map(key)); // recusados: a cópia local espera o usuário
    const gone = new Map();
    const ops = await wrap(s.outbox.getAll());
    const manual = new Set(ops.filter((o) => !o.auto).map(key)); // o usuário mexeu neste documento
    const redo = new Set(ops.filter((o) => o.auto && o.kind === 'recurrence' && !manual.has(key(o)) && alive.has(key(o))).map((o) => o.id));
    const bases = await getBases(s.meta);
    const docs = await getDocs(s.meta);
    const drop = (seq) => (s.outbox.delete(seq), delete bases[seq], delete docs[seq]); // quem sai da fila não deixa base para trás
    for (const op of ops) {
      const k = key(op);
      if (op.auto && !manual.has(k) && redo.has(op.kind === 'recurrence' ? op.id : op.data?.recurrence_id)) {
        drop(op.seq);
        continue;
      }
      if (op.action === 'delete') alive.delete(k);
      else if (alive.has(k) || op.create) alive.add(k);
      else {
        drop(op.seq);
        // Fila gravada por versão anterior do app não tem a marca: pode ser criação. Na dúvida a cópia local fica
        // (como qualquer recusado: fora dos saldos, o usuário descarta ou salva de novo) e a mensagem não afirma
        // uma exclusão que talvez não tenha existido.
        const unmarked = op.create === undefined;
        gone.set(k, { kind: op.kind, id: op.id, action: 'upsert', label: op.data?.name ?? op.data?.description ?? '',
          error: unmarked ? 'não foi enviado; salve de novo para manter' : 'foi excluído em outro aparelho' });
        if (unmarked) parked.add(k);
        continue;
      }
      queued.add(k);
    }
    for (const [kind, id] of await wrap(s.entities.getAllKeys())) {
      const k = kind + '/' + id;
      if (!queued.has(k) && !parked.has(k) && !server.has(k)) s.entities.delete([kind, id]);
    }
    for (const [k, c] of server) {
      if (queued.has(k)) continue;
      if (c.deleted) s.entities.delete([c.kind, c.id]);
      else s.entities.put({ kind: c.kind, id: c.id, data: c.data, rev: c.rev });
    }
    if (gone.size) s.meta.put({ key: 'rejected', value: [...list, ...gone.values()] });
    s.meta.put({ key: 'bases', value: bases });
    s.meta.put({ key: 'basedocs', value: docs });
    s.meta.put({ key: 'cursor', value: cursor });
    s.meta.put({ key: 'revs', value: true });
  });
}

// Geração da cópia local: sobe a cada wipe, para um sync em andamento descartar o resultado.
let gen = 0;
export const generation = () => gen;
export const checkGen = (g) => {
  if (g !== undefined && g !== gen) throw new Error('usuário mudou durante a sincronização');
};

// Reenfileira um upsert de cada entidade local (servidor restaurado de um backup mais antigo).
export const requeueAll = () =>
  tx(['entities', 'outbox'], 'readwrite', async (s) => {
    for (const r of await wrap(s.entities.getAll())) {
      s.outbox.add({ op_id: uuidv7(), kind: r.kind, id: r.id, action: 'upsert', data: r.data, create: true }); // o servidor perdeu: é criação
    }
  });

// Apaga tudo (troca de usuário no mesmo aparelho, ou logout sem pendências).
export const wipe = () => (
  gen++,
  tx(['entities', 'outbox', 'meta'], 'readwrite', (s) => {
    s.entities.clear();
    s.outbox.clear();
    s.meta.clear();
  })
);

// "Começar do zero": limpa dados, fila e recusados; mantém usuário e `synced` (o app volta aos primeiros passos).
export const resetLocal = () => (
  gen++,
  tx(['entities', 'outbox', 'meta'], 'readwrite', (s) => {
    s.entities.clear();
    s.outbox.clear();
    s.meta.delete('rejected');
    s.meta.delete('cursor');
    s.meta.delete('bases');
    s.meta.delete('basedocs');
    s.meta.delete('merged');
    s.meta.delete('lost');
  })
);

// Dados de outra pessoa nunca podem aparecer: se o usuário mudou, zera a cópia local.
// Com pendências do usuário anterior não apaga nada: a interface decide (M4).
export async function ensureUser(userId) {
  if ((await getMeta('user')) === userId) return false;
  if ((await unsent()) > 0) throw new Error('PENDING_OTHER_USER');
  await wipe();
  await setMeta('user', userId);
  return true;
}
