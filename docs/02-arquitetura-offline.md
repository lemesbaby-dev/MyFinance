# 02 — Arquitetura e estratégia offline

## Decisão central
Você escolheu a **opção B (cache + fila de escrita)**. Como o requisito é offline para **tudo**
(incluindo projeção e meses futuros), a consequência prática é:

> **O cliente guarda uma cópia completa dos dados do usuário e calcula tudo localmente.
> O servidor é armazenamento, autenticação e ponto de sincronização.**

Com ≤10 usuários e poucos milhares de linhas por pessoa, copiar tudo para o aparelho é barato
(~1–3 MB) e evita um motor de consulta parcial.

## Decisão proposta: lógica financeira só no cliente (JS)
Hoje o esqueleto calcula saldo, recorrência e parcelas em **Go**. Offline isso precisa existir
em **JS**. Manter as duas = dois lugares para divergir. Proposta:

- Saldo, recorrência e parcelas passam a viver **só no JS** (`frontend/src/lib/finance/`).
- O servidor deixa de calcular; o Go fica com auth, CRUD de linhas, sync e backup.
- Os testes do Go (`finance_test.go`) viram **vetores de teste** portados para o JS (dia 31, parcelas 33,34/33,33/33,33 etc.).
- Some o `summary` do servidor e o job de 24 h que materializa recorrências.

⚠️ **Precisa da sua confirmação** — é a maior mudança em relação ao esqueleto.

## Componentes
```
PWA (Svelte)
 ├─ IndexedDB ........ cópia dos dados + tabela `outbox` (fila de operações)
 ├─ lib/finance ...... saldo, recorrência, parcelas (puro, testável)
 ├─ lib/sync ......... push da outbox + pull de mudanças
 └─ Service Worker ... cache do "casco" (HTML/JS/CSS/ícones)

Servidor (Go + SQLite WAL)
 ├─ auth ............. login, sessão
 ├─ /api/sync ........ push (lote idempotente) e pull (por cursor)
 └─ SQLite ........... linhas + tombstones + `rev` crescente
```
Cliente usa a biblioteca `idb` (wrapper pequeno) ou IndexedDB puro. Sem SQLite-WASM (pesado).

## Identificadores
- **UUIDv7 gerado no cliente** para toda entidade (conta, categoria, lançamento, recorrência).
  Permite criar offline e reenviar sem duplicar.
- O servidor guarda o UUID como `id` (TEXT). `INTEGER` autoincrement deixa de ser a chave.

## Protocolo de sincronização (implementado no M2)
O servidor guarda **documentos JSON** numa só tabela `entities` (`user_id, kind, id, rev, deleted_at, data`),
com `kind` ∈ `account | category | recurrence | transaction`. `rev` é um contador **por usuário**
(cada escrita incrementa) e serve de cursor. Exclusão é lógica (tombstone), apagada de vez depois da retenção (ver "Limpeza de tombstones").

**Pull** — `GET /api/sync?since=<rev>&limit=<n≤1000>` →
`{ changes: [{kind, id, rev, deleted, data}], cursor, more }`. O app repete enquanto `more=true`.

**Push** — `POST /api/sync` (lote ≤ 500 operações, aplicado numa transação):
```json
{ "cursor": 42, "ops": [ { "op_id": "uuid", "kind": "transaction", "id": "uuid", "action": "upsert|delete", "data": { … } } ] }
```
Resposta `{ results: [{op_id, status, error?}] }`, com `status`:

| status | significado | o app faz |
|---|---|---|
| `ok` | aplicada | tira da fila |
| `dup` | `op_id` já aplicado (reenvio após queda de rede) | tira da fila |
| `gone` | item já excluído (exclusão vence edição) | tira da fila; o pull traz o tombstone; **aparece na lista de recusados** ("foi excluído em outro aparelho") |
| `conflict` | INSERT de ocorrência de recorrência duplicada (outro aparelho já gerou o mesmo dia), ou gerada por cópia antiga além do encerramento da regra (ver "Regra de recorrência escrita por cópia antiga") | descarta a cópia local |
| `rejected` | inválida (`error`) — formato, referências, cota, limite diário, ou UPDATE que colidiria com outra ocorrência da recorrência | registra para a interface mostrar: contador na barra de status e na aba Mais; o item fica marcado "não enviado" e **fora dos saldos** até ser descartado ou corrigido (salvar de novo) |

Só `ok` entra em `sync_ops` (reenviar uma recusada devolve o mesmo status). `delete` de id desconhecido é no-op `ok`.
Referências já presentes no documento gravado não são revalidadas na edição. `GET /api/sync` devolve também `rev`:
se o cursor do app for maior, o servidor foi restaurado de backup e o app reenfileira tudo e refaz o pull.

**Conflitos**: *última escrita vence* por documento, na ordem de chegada; **exclusão vence edição**.
⚠️ **Limitação conhecida**: não há detecção de conflito por `base_rev`. Se dois aparelhos editam o mesmo documento
offline, a edição que chegar por último substitui a outra por inteiro (todos os campos do documento, não só o que mudou).
`pay/unpay` é um upsert do lançamento inteiro (`status` + `paid_at`).

**Regra de recorrência escrita por cópia antiga** (issue #29). Um aparelho que fica semanas sem abrir estende as
recorrências com a regra que tem: regrava o documento inteiro, sem o encerramento que outro aparelho fez, e gera ocorrências nela.
Duas camadas impedem que isso desfaça o encerramento e duplique lançamentos:

- **App**: `init` não estende mais as recorrências; quem estende é o `onStatus`, depois de uma sincronização completa
  (o pull já trouxe o encerramento). Se a sincronização falhar por falta de rede, estende assim mesmo, para o app seguir utilizável
  (outro erro, como um 500, não estende: espera a próxima sincronização que der certo). O que essa extensão offline grava é
  barrado pelo servidor enquanto o cursor do aparelho for anterior ao encerramento; as exceções estão nas limitações (5) e (6).
- **Servidor**: o `cursor` do push diz até onde o app leu. Se a regra tem `rev` maior que o cursor (o app não viu a versão gravada;
  app antigo sem `cursor` vale 0), o upsert dela continua sendo o último documento, **menos** o que reabriria a regra:
  `end_date` não é tirado nem adiado, `active` não volta a `true` e `generated_until` não recua (vale o mais restritivo, sem recusar,
  para nada virar "recusado" no aparelho antigo). Se o início novo ficar depois do fim gravado, o documento gravado é mantido.
  Nessa mesma situação, INSERT de lançamento **pendente** volta `conflict` (o app descarta a cópia local) quando a regra gravada
  está desativada ("excluir todas": nenhuma pendente é legítima, com ou sem data final, porque "excluir todas" mantém o `end_date`
  que a regra já tinha), ou quando a data é **depois** do `end_date` (no próprio dia do fim entra). A conta não usa o
  `generated_until`: o aparelho que encerrou quase sempre
  estendeu antes, e a ordem regra/ocorrências dentro do lote não muda o resultado. Efetivado e lançamento que já existe
  (UPDATE) nunca são barrados.
  A decisão vale por lote e é tomada no 1º contato com a regra: as escritas do próprio lote não contam como "outro aparelho".
- Quem está em dia (cursor ≥ `rev` da regra) grava o que quiser: tirar ou adiar a data final e reativar continuam valendo.

⚠️ **Limitações**: (1) o cursor é por app, não por documento, e fica **atrás da própria escrita** do aparelho mais vezes do que
parece: sempre que o pull seguinte ao push não completa (app fechado ou rede caindo entre os dois), em lotes diferentes do mesmo
envio (fila com mais de 200 operações, ou resposta perdida e reenvio), e o cursor gravado volta a 0 depois de qualquer
`conflict`/`gone`/`rejected` ou de descartar um recusado, até o próximo pull (que vem depois do push). Nesse intervalo o aparelho
é tratado como cópia antiga da regra que ele mesmo acabou de gravar: **afrouxar a regra (tirar ou adiar a data final, reativar)
é desfeito em silêncio** (o push responde `ok`, vale o mais restritivo, e uma pendente nova além do fim antigo volta `conflict`
e é descartada). Hoje nenhum fluxo do app afrouxa uma regra (editar valor/descrição passa normalmente: só os três campos são
mesclados), mas "tirar/adiar a data final" (issue #33) cai nisso. Só o `base_rev` por operação (issue #26) resolve.
(2) Lançamento pendente que a cópia antiga gerou além do encerramento **e** o usuário editou offline sem efetivar é descartado junto.
(3) Servidor restaurado de backup: o app reenvia tudo com cursor 0, então a regra fica com o encerramento mais restritivo entre o
backup e o aparelho, e não é recriado um pendente que o usuário moveu para depois do fim da regra nem **nenhum** pendente de
regra desativada, com ou sem data final, mesmo com data até o `end_date`: uma atrasada de regra encerrada ("encerrar" deixa as
atrasadas pendentes) ou uma efetivada de repetição excluída que o usuário "desefetivou", que o backup não tinha, não voltam.
(4) App novo contra servidor antigo (rollback): só a camada do app vale; a extensão feita offline segue sem proteção, como antes.
(5) Efetivado nunca é barrado. Se o usuário efetiva offline uma ocorrência que a cópia antiga gerou além do encerramento e a
regra tinha sido dividida ("editar esta e as próximas" em outro aparelho), a regra nova já tem a pendente dela na mesma data:
ficam **uma efetivada (regra antiga) e uma pendente (regra nova) no mesmo dia**. Nada do usuário se perde e as duas aparecem
na lista; quem sobra é excluído à mão.
(6) Aparelho parado além da retenção do GC (ver "Limpeza de tombstones"): o push dá 409, a cópia local é trocada e a fila sobe
com o cursor **novo**, então a proteção do servidor não atua. O app tira da fila, na troca, a extensão automática das
recorrências (e a refaz depois, sobre a regra do servidor), mas **não** tira o que o usuário gravou: uma edição offline da regra
(documento inteiro, feito sobre a cópia antiga) regrava a regra sem o encerramento do outro aparelho, e uma pendente gerada pela
extensão que o usuário editou sem efetivar entra mesmo além do fim. O mesmo vale para fila gravada por versão anterior do app
(sem a marca `auto`) e para o app antigo em cache, que estende ao abrir. Efeito colateral de tirar a extensão da fila: a regra
do servidor tem `generated_until` menor e a extensão refeita gera de novo as datas, então uma ocorrência gerada pela extensão
que o usuário **excluiu** offline volta, e uma que ele **mudou de data** offline fica duplicada (a movida e uma nova na data
original); nada se perde, sobra excluir à mão. Há ainda uma corrida: `extendRecurrences` lê as regras e grava depois; se uma
troca ou atualização da cópia local (`replaceAll`/`applyChanges`) commita entre os dois, a regra da cópia antiga é gravada por
cima da nova e sobe com o cursor novo (janela de milissegundos: a extensão offline rodando enquanto a rede volta).
Só a issue #26 resolve os dois.

**Isolamento e limites**: toda leitura/escrita filtra por `user_id`; ids e `op_id` valem por usuário.
Cota: 50 mil documentos e 20 MB por usuário, 16 KB por documento; os contadores (`rows_n`, `bytes_n`, `total_n`) ficam em `users`
e são atualizados dentro do push (recalculáveis: ver `recountSQL` em `store.go`), sem varrer `entities` a cada push.
`sync_ops` guarda só os últimos 2000 `op_id`s por usuário (e nada com mais de 90 dias). Limite de 20 000 operações por usuário
por dia (UTC; as que passarem voltam `rejected` "limite diário"). Rate limit: 120 pushes/min e 300 pulls/min por usuário.

**Limpeza de tombstones (GC)**: o próprio servidor apaga, na subida e uma vez por dia, os tombstones excluídos há mais
que `TOMBSTONE_RETENTION_DAYS` (padrão 180; `0` desliga). Só linhas com `deleted_at` saem; `total_n` desce junto (libera o teto de 4x).
Cada usuário guarda em `users.gc_rev` o maior `rev` de tombstone já descartado (o **marco**). Um cursor menor que o marco
perdeu alguma exclusão, então **não** pode ser atendido de forma incremental:

- `GET /api/sync?since=<rev>` com `since < gc_rev` → **409** `{error, resync: true}`. O app relê tudo com
  `GET /api/sync?since=0&full=1` (mesma resposta e paginação do pull; na última página o `cursor` nunca fica atrás do marco)
  e **troca a cópia local pelo estado do servidor numa transação só** (`db.replaceAll`), mantendo a fila pendente:
  item na fila não é sobrescrito e continua valendo; o resto que o servidor não tem é apagado.
- `POST /api/sync` leva o `cursor` do app; se `cursor < gc_rev` (ou sem `cursor`) → **409** `{error, resync: true}` e nada é
  aplicado. Sem isso, a edição pendente de um documento excluído e já coletado seria um INSERT (o servidor não tem mais como
  responder `gone`) e o documento voltaria. O app refaz a cópia pelo pull e só então reenvia a fila.
- Na troca, um upsert da fila para documento que o servidor não tem e que **não é criação** sai da fila e entra nos recusados
  ("foi excluído em outro aparelho"), igual ao `gone`. Para saber o que é criação, cada operação da fila leva a marca local
  `create` (não havia cópia local ao gravar, ou o envio anterior foi recusado); ela não vai no push. Operação enfileirada por
  versão anterior do app não tem a marca: na dúvida não é enviada **nem** apagada (fica como recusado com a mensagem
  "não foi enviado; salve de novo para manter", a cópia local é mantida fora dos saldos, e salvar de novo a recria).
  Regra de recorrência recusada não é regravada sozinha pelo `extendRecurrences` enquanto estiver na lista.
- Também na troca, sai da fila (sem virar recusado) a **extensão automática** das recorrências feita sobre a cópia antiga: a
  regravação da regra e as ocorrências que ela gerou, para regra que o servidor tem. Enviadas com o cursor novo elas reabririam
  uma regra encerrada em outro aparelho (issue #29); vale a regra do servidor e o app estende de novo depois do sync. Essas
  operações levam a marca local `auto` (só o `extendRecurrences` grava com ela; não vai no push). Se a fila tem qualquer operação
  do usuário para a regra, ela e suas ocorrências ficam como estão; ocorrência que o usuário efetivou ou editou também fica.
- O marco é conferido junto da leitura/escrita: no pull ele é lido **depois** da consulta (um GC no meio vira um 409 a mais,
  nunca um 200 sem a exclusão) e no push é comparado **dentro** da transação do lote.
- O app lê o cursor uma vez por envio: uma recusa zera o cursor gravado (o pull seguinte relê tudo), mas os lotes seguintes
  do mesmo envio continuam mandando o cursor com que começaram, para não serem recusados como cópia antiga.
- Lançamento novo na fila que aponta para conta/recorrência excluída e coletada segue o caminho normal: `rejected`.
- **App antigo** (sem `full=1` e sem `cursor`): só passa a receber 409 depois que o usuário dele tiver um marco (`gc_rev > 0`).
  O sync falha com a mensagem do servidor ("Atualize o app: feche e abra de novo."), o cursor não avança e a fila fica intacta até a página recarregar com a versão nova.
  Por isso o sinal é um erro, e não um campo novo num 200, que o app antigo ignoraria seguindo com dados já excluídos.

⚠️ **Limitações conhecidas do GC**: (1) o tombstone de um documento cuja exclusão chegou enquanto havia edição local na fila é
pulado pelo pull; se esse aparelho ficar offline até o tombstone ser coletado **e** nenhuma exclusão mais nova for coletada
depois do cursor dele, a edição recria o documento. (2) O índice único de ocorrências ignora tombstones (antes e depois do GC):
quem impede uma ocorrência excluída de voltar é o `generated_until` da recorrência. (3) Criação com confirmação perdida:
o aparelho cria um documento, o servidor aplica, a resposta se perde e o aparelho some por mais que a retenção; nesse meio-tempo
o documento é excluído em outro aparelho, o tombstone é coletado e o `sync_ops` (90 dias) já esqueceu o `op_id`. Na volta a
operação continua marcada como `create` (a marca é local e não sabe que o servidor chegou a aplicar), fica na fila e recria o
documento.

**Referências a categorias** (`category_id`, `parent_id`) para categoria inexistente ou excluída **não** são recusadas:
o servidor grava `null` ("cura"). `account_id`, `transfer_account_id` e `recurrence_id` inválidos continuam `rejected`.
Datas valem de 1900 a 2200 e valores < R$ 1 trilhão, no servidor e no app.

**No app** (`frontend/src/lib/`): `db.js` (IndexedDB: `entities`, `outbox`, `meta`; grava dado e operação na
mesma transação), `sync.js` (push → pull; offline não é erro), `session.js` (de quem é o token e a cópia local), `uuid.js` (UUIDv7).
O pull **não sobrescreve** item com alteração local ainda na fila. Ao trocar de usuário no aparelho, a cópia local é zerada.
Se a cópia é de outra conta com alterações não enviadas (ou recusadas), o token da conta nova **não é gravado** (fica em memória) até
o usuário escolher "Descartar e continuar" ou entrar com a outra conta; o token salvo leva o `userId` e, ao abrir, é comparado com
o usuário da cópia local (divergiu: tela de bloqueio). Nada é enviado enquanto bloqueado. O push divide o lote ao meio em 400/413
(até 1 op; a que continuar falhando vira "recusada") e limita cada lote a ~600 KB.

**Quando sincroniza**: ao abrir, ao voltar `online`, após cada gravação (debounce 2 s) e botão manual.
Falha de rede ⇒ a operação continua na outbox; nada se perde. (M2: ao abrir, ao voltar online, ao voltar à aba e 1,5 s após gravar.)

**Ordem**: a outbox é enviada na ordem de criação; o servidor valida referências (conta existe e é do usuário).

## Recorrências e parcelas offline
- Regra de recorrência é uma entidade; as **ocorrências são lançamentos** gerados no cliente
  (12 meses à frente), ligados por `recurrence_id`.
- Índice único `(recurrence_id, date)` no servidor com `ON CONFLICT DO NOTHING` impede duplicata
  se dois aparelhos materializarem a mesma janela.
- **Janela rolante**: depois de cada sincronização completa (ou ao abrir sem rede), o cliente estende as ocorrências
  até hoje + 12 meses (substitui o job de 24 h do servidor). Se ninguém abre o app, ninguém precisa dos lançamentos.
  Nunca antes do 1º pull: ver "Regra de recorrência escrita por cópia antiga".
- Parcelas: N lançamentos com o mesmo `installment_group`, gerados no cliente.

## Mudança em relação ao esqueleto
| Esqueleto | Passa a ser |
|---|---|
| `id INTEGER` | `id TEXT` (UUIDv7) |
| token único `FINANCAS_TOKEN` | login por usuário + sessão |
| sem `user_id` | `user_id` em todas as tabelas |
| `/api/summary`, `/api/transactions…` | `/api/sync` (+ auth) |
| cálculo em Go | cálculo em JS |
| delete físico | `deleted_at` (tombstone) |

## Deploy (VM)
- 1 VM pequena, **Caddy** (HTTPS automático via Let's Encrypt) → Go em `127.0.0.1:8080`, que também serve o front.
- Firewall: só 22 (por chave), 80, 443.
- Backup: `scripts/backup.sh` diário (`sqlite3 .backup`, rotação) + cópia para fora da VM (rclone/scp, exemplos no script).
  Restauração testada com `scripts/restore-test.sh` (integrity_check + contagem de linhas).
- Domínio/subdomínio apontando para a VM (necessário para HTTPS e para PWA instalar).
