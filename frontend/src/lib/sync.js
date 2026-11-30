// Sincronização: envia a fila (outbox) e depois busca as mudanças do servidor.
// Sem rede não é erro: a fila fica guardada e tentamos de novo quando a rede voltar.
import { api, ApiError } from './api.js';
import * as db from './db.js';
import * as session from './session.js';

const BATCH = 200; // o servidor aceita até 500 por lote
const MAX_BYTES = 600_000; // e 1 MB por requisição: ficamos bem abaixo

const listeners = new Set();
export const onStatus = (fn) => (listeners.add(fn), () => listeners.delete(fn));
const emit = (s) => listeners.forEach((fn) => fn(s));

// Última tentativa falhou por falta de rede (navigator.onLine nem sempre percebe: wifi sem internet).
let offline = false;

export async function status(extra = {}) {
  const rejected = await db.getMeta('rejected', []);
  return {
    offline,
    pending: await db.pending(),
    rejected: rejected.length,
    conflicts: rejected.filter((r) => r.conflict).length, // desses, quantos são "mudou em outro aparelho" (entram nos saldos)
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
    ...extra,
  };
}

const changed = db.checkGen;

// Primeiros ops da fila até BATCH ou ~MAX_BYTES (sempre pelo menos 1).
const take = (ops) => {
  let bytes = 0;
  const out = [];
  for (const op of ops) {
    bytes += JSON.stringify(op).length;
    if (out.length && bytes > MAX_BYTES) break;
    out.push(op);
  }
  return out;
};

// Servidor anterior à issue #26 (rollback): recusa o campo `base_rev`. Descoberto pelo 400 que cita o campo; vale até
// o fim deste envio (o próximo tenta de novo com o campo: custa um 400 a mais enquanto o servidor for o antigo).
let legacy = false;

// Envia o lote; se o servidor responder 400/413, divide ao meio e tenta de novo (até 1 op).
// Uma op que sozinha continua dando 400/413 vira "rejected" local, para não travar a fila.
async function send(ops, g, cursor) {
  try {
    // seq, create e auto são marcas locais; o cursor prova ao servidor que esta cópia viu todas as exclusões já descartadas.
    // base_rev: o rev do documento em que a operação se baseou (ver db.js); sem base conhecida vai sem o campo.
    const wire = ({ seq, create, auto, base, base_rev, ...op }) => (legacy || base_rev === undefined ? op : { ...op, base_rev });
    const { results } = await api.push(ops.map(wire), cursor);
    changed(g);
    return results;
  } catch (e) {
    if (!(e instanceof ApiError) || (e.status !== 400 && e.status !== 413)) throw e;
    if (!legacy && e.status === 400 && /base_rev/.test(e.message)) {
      legacy = true; // o mesmo lote, sem o campo: a fila não vira "recusado" por causa de um rollback do servidor
      return send(ops, g, cursor);
    }
    if (ops.length === 1) return [{ op_id: ops[0].op_id, status: 'rejected', error: e.message }];
    const mid = ops.length >> 1;
    const first = await send(ops.slice(0, mid), g, cursor);
    return [...first, ...(await send(ops.slice(mid), g, cursor))];
  }
}

const labelOf = (op) => op.data?.name ?? op.data?.description ?? '';

// Conflito falso de repetição (B1 do review do PR #38): a versão do servidor só difere da BASE em que o usuário editou
// em `generated_until`, ou seja, ninguém mexeu na repetição; outro aparelho só a estendeu (e regravou a regra). Decidido
// aqui e não no servidor: ele não guarda a versão anterior do documento, então só quem editou sabe qual era a base;
// mandá-la no push seria campo novo no protocolo (o servidor anterior recusa campo desconhecido).
const onlyExtended = (base, now) => [...new Set([...Object.keys(base), ...Object.keys(now)])].every((k) => k === 'generated_until' || (base[k] ?? null) === (now[k] ?? null));

async function push(g) {
  // Lido uma vez por envio: uma recusa zera o cursor GRAVADO (para o pull reler tudo), mas a cópia local continua
  // tão em dia quanto estava. Mandar esse 0 no lote seguinte faria o servidor recusá-lo como cópia velha demais.
  const cursor = await db.getMeta('cursor', 0);
  legacy = false;
  for (;;) {
    const ops = take(await db.nextOps(BATCH));
    if (!ops.length) return;
    const results = await send(ops, g, cursor);
    const byId = new Map(results.map((r) => [r.op_id, r]));
    const done = [], drop = [], rejected = [], acked = [], stale = [], lost = [];
    let keep = []; // edições de repetição em conflito falso: ficam na fila e vão de novo, uma vez (ver db.settle)
    const kept = (k) => keep.some((x) => x.kind + '/' + x.id === k);
    let reset = false;
    const held = new Set(); // lançamentos cuja criação vai de novo (abaixo): as operações seguintes deles esperam junto
    for (const op of ops) {
      const r = byId.get(op.op_id);
      if (!r) continue; // sem resposta: continua na fila
      const ref = { kind: op.kind, id: op.id };
      const key = op.kind + '/' + op.id;
      // As operações seguintes da mesma repetição neste lote partiram da mesma versão e voltam `stale` junto: seguem com ela.
      if (r.status === 'stale' && op.action === 'upsert' && (kept(key) || (!op.auto && op.kind === 'recurrence' && op.base?.data && onlyExtended(op.base.data, r.data)))) {
        keep.push({ ...ref, seq: op.seq, rev: r.rev, data: r.data });
        continue;
      }
      // …a não ser que uma delas tenha entrado (deixou o documento igual ao do servidor): é a última palavra do usuário,
      // e reenviar as anteriores passaria por cima dela.
      if (kept(key) && (r.status === 'ok' || (r.status === 'dup' && r.rev !== undefined))) {
        done.push(...keep.filter((x) => x.kind + '/' + x.id === key).map((x) => x.seq));
        keep = keep.filter((x) => x.kind + '/' + x.id !== key);
      }
      // Lançamento novo recusado como duplicado ou "além do fim" de uma repetição cuja edição ainda vai ser reenviada
      // (ex.: a data final foi adiada, mas o servidor ainda tem a antiga): vai de novo depois dela, uma vez. Com ele ficam
      // TODAS as operações seguintes do mesmo lançamento, qualquer que seja a resposta (B1 do review do PR #43): a exclusão
      // não tem `data` e volta `ok`; se saísse da fila aqui, no reenvio o acerto da issue #41 (db.settle, `lost`) acharia só
      // o que veio antes dela (efetivar) e o aplicaria na ocorrência do outro aparelho.
      if (held.has(key) || (r.status === 'conflict' && kept('recurrence/' + op.data?.recurrence_id))) { held.add(key); continue; }
      // aplicada: a cópia local e as próximas operações do documento passam a partir do rev que ela deixou.
      // dup sem rev = outro aparelho mexeu depois: as próximas mantêm a base antiga (e o servidor acusa o conflito).
      if (r.status === 'ok' || (r.status === 'dup' && r.rev !== undefined)) acked.push({ ...ref, seq: op.seq, rev: r.rev });
      // stale (issue #26): o documento mudou em outro aparelho depois da versão em que esta operação se baseou. O servidor
      // não aplicou e mandou a versão atual: ela vira a cópia local, e a versão deste aparelho fica guardada no aviso para
      // o usuário escolher (Mais › Recusados). Gravação automática (extensão das recorrências) é só descartada: o app refaz.
      if (r.status === 'stale') {
        stale.push({ ...ref, rev: r.rev, data: r.data });
        if (!op.auto) rejected.push(op.action === 'delete'
          ? { ...ref, action: 'delete', label: r.data?.name ?? r.data?.description ?? '', conflict: true, error: 'mudou em outro aparelho antes de a sua exclusão chegar; não foi excluído' }
          : { ...ref, action: 'upsert', label: labelOf(op), conflict: true, data: op.data, ...(op.base?.multi && { partial: true }), error: 'mudou em outro aparelho antes de a sua alteração chegar; ficou valendo a de lá' });
      } else if (r.status !== 'ok' && r.status !== 'dup') reset = true;
      if (r.status === 'conflict') {
        drop.push([op.kind, op.id]); // outro aparelho já gerou este item
        // Issue #41: se o usuário agiu nesta ocorrência gerada aqui, a ação vai para a que ficou (db.settle, app.sweepLost).
        if (op.auto && op.kind === 'transaction' && op.data?.recurrence_id) lost.push({ id: op.id, data: op.data });
      }
      // gone = excluído em outro aparelho (o pull traz o tombstone): também fica visível para o usuário
      if (r.status === 'gone') rejected.push({ kind: op.kind, id: op.id, action: op.action, label: labelOf(op), error: 'foi excluído em outro aparelho' });
      if (r.status === 'rejected') rejected.push({ kind: op.kind, id: op.id, action: op.action, label: labelOf(op), error: r.error });
      done.push(op.seq);
    }
    if (!done.length && !keep.length) throw new Error('servidor não respondeu às operações');
    // Repetição que vai ser reenviada: a cópia local continua sendo a do usuário, e o que este lote tenha registrado
    // dela (extensão automática descartada, aviso de uma edição anterior) deixa de valer.
    const mine = (x) => !kept(x.kind + '/' + x.id);
    // o pull pulou itens que estavam na fila: refaz a leitura completa (idempotente, dados pequenos)
    await db.settle({ ack: done, rejected: rejected.filter((x) => !x.conflict || mine(x)), drop, resetCursor: reset, acked, stale: stale.filter(mine), keep, lost }, g);
  }
}

// Devolve true se o servidor estava ATRÁS do app (backup restaurado): tudo local foi reenfileirado.
async function pull(g) {
  let since = await db.getMeta('cursor', 0);
  let known = since; // o cursor gravado: é ele que denuncia servidor restaurado, mesmo quando a leitura recomeça do zero
  // Cópia local gravada pela versão anterior do app não tem o `rev` de cada documento (a base do `base_rev`, issue #26):
  // relê tudo uma vez para carimbar. Se o servidor já limpou tombstones a releitura vira o 409 de sempre (troca a cópia).
  if (!(await db.getMeta('revs', false))) since = 0;
  let restored = false;
  let full = null; // ressincronização completa: junta as páginas e troca a cópia local de uma vez só
  for (;;) {
    let page;
    try {
      page = await api.pull(since, !!full);
    } catch (e) {
      // 409 resync: o servidor já descartou exclusões que este cursor não viu. Relê tudo desde o zero.
      if (!e.resync || full) throw e;
      full = [];
      since = 0;
      continue;
    }
    const { changes, cursor, more, rev } = page;
    changed(g);
    if (!restored && rev !== undefined && known > rev) {
      await db.requeueAll();
      await db.setMeta('cursor', 0);
      since = known = 0;
      restored = true;
      continue;
    }
    known = 0; // só a 1ª página compara: as seguintes já gravaram cursor menor
    if (full) {
      for (const c of changes) full.push(c);
      if (!more) await db.replaceAll(full, cursor, g);
    } else await db.applyChanges(changes, cursor, g, !more);
    since = cursor;
    if (!more) return restored;
  }
}

let running = null;

// Resolve { ok, offline, error }; ok só quando push e pull completaram. Chamadas simultâneas compartilham a mesma execução.
export function sync() {
  running ??= (async () => {
    let result = { ok: true };
    try {
      // Conta bloqueada ou token de outro usuário: nada é enviado nem baixado.
      if (!(await session.canSync())) throw new Error('conta não confirmada neste aparelho');
      const g = db.generation();
      emit(await status({ syncing: true }));
      const round = async () => {
        await push(g);
        if (await pull(g)) {
          await push(g);
          await pull(g);
        }
      };
      try {
        await round();
      } catch (e) {
        if (!e.resync) throw e;
        // O servidor recusou o push inteiro: esta cópia é mais velha que o GC de tombstones.
        // Refaz a cópia pelo pull (a fila sobrevive, menos a extensão automática de recorrências: ver db.replaceAll)
        // e só então reenvia.
        await pull(g);
        await round();
      }
    } catch (e) {
      // status 0 = sem conexão; 401 já foi tratado por api.js (volta ao login)
      result = e instanceof ApiError && e.status === 0 ? { ok: false, offline: true } : { ok: false, error: e.message };
    }
    offline = !!result.offline;
    try {
      emit(await status({ syncing: false, ok: result.ok, error: result.error ?? '' }));
    } catch (e) {
      result = { ok: false, error: e.message };
    }
    return result;
  })().finally(() => (running = null));
  return running;
}

let timer = null;
// Agenda um envio logo após gravar (junta várias gravações seguidas).
export function syncSoon(ms = 1500) {
  clearTimeout(timer);
  timer = setTimeout(() => sync().catch(() => {}), ms);
}

// O que a interface usa para gravar: local primeiro, rede depois.
export const save = async (kind, id, data) => (await db.save(kind, id, data), emit(await status()), syncSoon());
export const remove = async (kind, id) => (await db.remove(kind, id), emit(await status()), syncSoon());
// Várias gravações atômicas, um único aviso de status. Ver db.saveMany para o formato dos itens.
export const saveMany = async (items) => (await db.saveMany(items), emit(await status()), syncSoon());

// Sincroniza ao abrir, ao voltar a rede e ao voltar para o app.
export function startAutoSync() {
  const go = () => sync().catch(() => {});
  addEventListener('online', go);
  addEventListener('offline', () => status().then(emit).catch(() => {}));
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && go());
  go();
}
