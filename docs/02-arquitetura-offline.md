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
{ "cursor": 42, "ops": [ { "op_id": "uuid", "kind": "transaction", "id": "uuid", "action": "upsert|delete", "data": { … }, "base_rev": 40 } ] }
```
`base_rev` (opcional, issue #26) é o `rev` do documento em que a operação se baseou; ver "Conflito por `base_rev`".
Resposta `{ results: [{op_id, status, error?, rev?, data?}] }`, com `status`:

| status | significado | o app faz |
|---|---|---|
| `ok` | aplicada; `rev` é o do documento depois dela | tira da fila; a cópia local e as próximas operações do documento passam a partir desse `rev` |
| `dup` | `op_id` já aplicado (reenvio após queda de rede); traz `rev` só se o documento ainda é o que a operação gravou | tira da fila; com `rev`, idem `ok` |
| `stale` | o documento mudou depois do `base_rev` da operação: **nada é gravado**; `rev` e `data` trazem a versão atual. Só para operação que mandou `base_rev` | tira da fila, passa a mostrar a versão do servidor e guarda a do aparelho num aviso em *Mais › Mudou em outro aparelho* para o usuário escolher. Exceção: repetição que só foi estendida lá é reenviada sozinha (ver "Conflito falso de repetição") |
| `gone` | item já excluído (exclusão vence edição) | tira da fila; o pull traz o tombstone; **aparece na lista de recusados** ("foi excluído em outro aparelho") |
| `conflict` | INSERT de ocorrência de recorrência duplicada (outro aparelho já gerou o mesmo dia), ou gerada por cópia antiga além do encerramento da regra (ver "Regra de recorrência escrita por cópia antiga") | descarta a cópia local. Se o usuário tinha agido nessa ocorrência ("só esta"), a ação vai para a que ficou (ver "Ação do usuário numa ocorrência duplicada") |
| `rejected` | inválida (`error`) — formato, referências, cota, limite diário, ou UPDATE que colidiria com outra ocorrência da recorrência | registra para a interface mostrar: contador na barra de status e na aba Mais; o item fica marcado "não enviado" e **fora dos saldos** até ser descartado ou corrigido (salvar de novo) |

Só `ok` entra em `sync_ops` (reenviar uma recusada devolve o mesmo status). `delete` de id desconhecido é no-op `ok`.
Referências já presentes no documento gravado não são revalidadas na edição. `GET /api/sync` devolve também `rev`:
se o cursor do app for maior, o servidor foi restaurado de backup e o app reenfileira tudo e refaz o pull.

**Conflitos**: ver a seção seguinte. `pay/unpay` é um upsert do lançamento inteiro (`status` + `paid_at`).

### Conflito por `base_rev` (issue #26)
Regra: **operação baseada em versão antiga não é aplicada, e o usuário escolhe**. Nenhuma edição some em silêncio; não há
mescla por campo (o documento é a unidade).

**Onde a base fica (app)**. Cada documento da cópia local guarda `rev`: o `rev` do servidor de que a cópia descende. Vem do
pull e da resposta do push; `0` = criado no aparelho e ainda não enviado; ausente = gravado pela versão anterior do app.
Ao gravar, a operação recebe o `rev` da cópia naquele instante. As bases ficam em `meta.bases` (`seq → rev`), **fora** do
registro da operação: o app anterior manda no push todo campo da operação que não conhece, e o servidor anterior recusa campo
desconhecido; assim a fila gravada pela versão nova continua enviável depois de um rollback. No envio a base vira `base_rev`.
Sem base conhecida a operação vai sem o campo e vale a regra antiga (último documento vence; "cópia antiga" por cursor).
Na 1ª sincronização da versão nova o pull relê desde 0 uma vez para carimbar os `rev` (marca `revs` em `meta`).

**Regra do servidor** (`apply` em `store/sync.go`), para os quatro tipos de documento:

| operação com `base_rev` | documento no servidor | resultado |
|---|---|---|
| upsert ou delete | `rev` ≤ `base_rev` (ninguém mexeu) | aplica |
| upsert | mudou, mas o conteúdo normalizado é idêntico ao que chegou | `ok`, sem gravar (dois aparelhos fizeram a mesma coisa) |
| upsert | mudou desde a base | `stale` |
| delete | mudou desde a base | `stale`: **não exclui** (a edição do outro aparelho sumiria) |
| upsert | excluído | `gone`, como sempre (exclusão vence edição, e aparece em Recusados) |
| delete | excluído ou desconhecido | `ok`, sem efeito |
| upsert | não existe (inclusive tombstone já coletado) | cria, como sempre |

- **Edições encadeadas offline** do mesmo documento levam todas a mesma base. No mesmo lote, o servidor usa como base o `rev`
  que o próprio lote acabou de deixar no documento. Entre lotes, o `ok` devolve o `rev` e o app regrava a base das operações
  seguintes do mesmo documento na mesma transação em que tira a operação da fila (`db.settle`).
- **Resposta perdida**: o reenvio volta `dup`. Se o documento gravado ainda é o que aquela operação mandou (comparação do
  conteúdo normalizado; tombstone, no caso de exclusão), o `dup` traz o `rev` e a cadeia continua. Se outro aparelho mexeu no
  meio, vem sem `rev`: as operações seguintes mantêm a base antiga e voltam `stale`. Não há coluna nova em `sync_ops`.
- **`stale` não entra em `sync_ops`**: reenviar devolve `stale` de novo.
- **Ressincronização 409** (`replaceAll`): a fila, as bases e o `rev` da cópia local dos itens na fila não são tocados. O
  reenvio é julgado pelo `rev` que o aparelho tinha, e não pelo cursor novo. As operações que o `replaceAll` tira da fila
  levam junto as entradas delas em `meta.bases` e `meta.basedocs`.
- **Isolamento**: a base só é comparada com o documento do próprio usuário; o `stale` só devolve documento dele.

**No app** (`sync.js` `push`, `db.js` `settle`). No `stale`, a cópia local vira a versão do servidor (que entra nos saldos) e a
versão do aparelho fica guardada no aviso (`conflict: true`, um por documento, sempre a última). A aba *Mais* tem duas
seções, porque são coisas diferentes: **Mudou em outro aparelho** (conflito: o item segue valendo e **entra** nos saldos) e
**Recusados pelo servidor** (o item **não entra** nos saldos). A faixa do topo conta os dois separados. No conflito:

- alteração: "mudou em outro aparelho antes de a sua alteração chegar; ficou valendo a de lá", e uma linha por campo
  diferente com os dois valores formatados ("Valor: a sua versão R$ 20,00 · a que está valendo R$ 10,00"; dinheiro, data,
  nome da conta e da categoria, "efetivado"/"pendente", "ativa"/"encerrada", ritmo por extenso; `lib/conflict.js`). "A que
  está valendo", e não "a de lá": depois do aviso o item pode ter sido salvo de novo no próprio aparelho. Se a diferença
  está só em campo que a tela não mostra (data em que foi efetivado, parcelas), sai uma linha genérica, nunca aviso vazio.
  **Usar a minha** regrava o documento inteiro do aparelho sobre a versão atual (inclusive o que foi mudado lá: a lista
  mostra o que volta atrás); **Deixar como está** descarta a versão do aparelho e **não grava nada**, em nenhum tipo de
  documento: fica valendo a versão do servidor, que já é a cópia local.
- exclusão: "mudou em outro aparelho antes de a sua exclusão chegar; não foi excluído". O item volta para a lista.
  **Excluir** refaz a exclusão; **Deixar como está** mantém.
- **O aviso só sai por um dos dois botões.** Ele guarda a única cópia da versão do aparelho, então salvar o item por
  outra tela (efetivar na lista, editar no formulário) **não** o apaga: a edição nova é gravada e enviada normalmente,
  sobre a versão que ficou valendo, e o aviso continua lá com a versão antiga do aparelho ("Usar a minha" depois disso
  regrava essa versão antiga por cima da edição nova; as linhas de diferença mostram). Gravação automática também não apaga.
- **Repetição cuja ação gravou outros documentos** (`partial` no aviso; a marca vem de `meta.basedocs`, ver abaixo): os
  lançamentos da ação já foram aplicados (alterados, excluídos ou passados para outra repetição) e a regra não. O aviso
  diz que a mudança ficou pela metade e o que cada botão faz. **Usar a minha** grava a versão do aparelho e termina a
  mudança; saem junto as pendentes da repetição além do fim dessa versão (`beyond`): a ação original já tinha tirado ou
  religado as que existiam, então o que há ali nasceu de uma extensão feita sobre a regra ainda aberta. **Deixar como
  está** não grava nada (N1 do re-review do PR #38): a repetição fica como está no servidor, a mudança continua pela
  metade e a pessoa a **refaz** (encerrar de novo, pôr a data final de novo); com o aparelho em dia, a nova tentativa
  vale inteira, sem aviso. O app não tenta adivinhar "o encerramento que o aparelho queria": a versão guardada no aviso
  não diz o que a pessoa mudou, só como o documento ficou, e aplicar parte dela desfazia mudança do outro aparelho.
- Enquanto o aviso espera, a repetição segue sendo estendida (neste aparelho e no outro), sobre a versão do servidor.

**Extensão automática das repetições** (`extendRecurrences`, marca `auto`): **só regrava a regra quando gera ocorrência**
(ou, uma vez por regra, quando o horizonte passa da data final: é o que a tela usa para mostrar "encerrada"). Antes
regravava o `generated_until` todo dia, em todo aparelho que abrisse o app, e subia o `rev` da regra sem ninguém mexer
nela. Sem ocorrência nova o `generated_until` antigo serve igual: não há data da regra entre ele e o horizonte. Uma mensal
passa a subir de `rev` uma vez por mês. A regravação leva a base da regra que foi
**lida** (não a da cópia local na hora de gravar). Se a regra mudou em outro aparelho, ou a cópia local foi trocada entre a
leitura e a gravação, o servidor responde `stale`, o app descarta a regravação **sem aviso**, fica com a regra do servidor e
estende de novo depois do sync. Ela não sobrescreve mais descrição, valor, data final nem nenhum outro campo.

**Conflito falso de repetição** (B1 do review do PR #38). Mesmo regravando só quando gera, a extensão de outro aparelho
sobe o `rev` da regra, e uma edição offline da repetição feita sobre a versão anterior voltaria `stale` sem ninguém ter
mexido nela. O app resolve sozinho, sem aviso:

- Ao gravar uma edição **do usuário** numa repetição, o app guarda em `meta.basedocs` (`seq → { data, multi }`, fora da
  operação, como `meta.bases`) o documento sobre o qual ela foi feita. `multi` = a ação gravou outros documentos junto.
  O `generated_until` guardado nessa base é o da **última versão vinda do servidor**, e não o da cópia local: cada
  repetição da cópia local leva o campo `sgu` (fora de `data`), que as gravações locais carregam adiante e que some
  quando a versão do servidor é gravada (pull, `stale`). Faz diferença quando o aparelho estendeu sem rede antes da ação.
  **Mesmo dia (issue #39):** se o outro aparelho abriu o app no **mesmo dia** dessa extensão sem rede, os dois calculam
  o mesmo horizonte: a regravação automática chega com conteúdo idêntico ao do servidor (`ok`) e a edição do usuário
  **não** volta `stale`, mas as ocorrências que o outro aparelho gerou (as daqui voltam `conflict`) não receberam a
  ação. Por isso a base leva também a marca `ext` quando o `generated_until` da cópia local não é o `sgu` (este
  aparelho já tinha estendido sozinho), e a edição **confirmada** com essa marca entra em `meta.merged` do mesmo jeito
  (`db.settle`), junto com `had`: os ids dos lançamentos da repetição, depois do corte, que este aparelho já tinha na
  hora da confirmação. O acerto pós-pull **não toca** neles (a ação já passou por eles): num aparelho só, ou sem
  colisão, ele roda e não muda nada. `ext` e `had` são só locais: não vão no push nem nos documentos, e saem junto com
  `basedocs`/`merged`. Cópia local sem `sgu` (gravada pela versão anterior do app) não é marcada.
- Se a operação volta `stale` e a versão do servidor **só difere dessa base em `generated_until`** (comparação campo a
  campo, ausente = `null`), ela **fica na fila** e é reenviada no lote seguinte com `base_rev` = `rev` do servidor e o
  **maior `generated_until`** (o que o outro aparelho gerou não é gerado de novo). Se a edição mudou o ritmo
  (`frequency`, `interval_n`, `start_date`), vale o `generated_until` dela: é o da sequência nova. As operações seguintes da
  mesma repetição (inclusive a extensão automática feita offline) partiram da mesma versão e seguem junto; a cópia local
  continua sendo a do usuário. **Uma vez só**: a base é apagada no reenvio; se voltar `stale` de novo, é aviso normal.
- Lançamento novo da mesma repetição recusado como `conflict` no mesmo lote (ex.: a data final foi adiada, mas o servidor
  ainda tinha a antiga) também fica na fila e vai de novo depois da regra, uma vez.
- **Completar a ação** (`sweepMerged`, depois da sincronização completa seguinte): o outro aparelho só subiu o `rev` porque
  gerou ocorrências, que não existiam neste aparelho quando o usuário agiu. São as pendentes da repetição com data depois
  do `generated_until` da base (guardada em `meta.merged`), que é o da última versão vinda do servidor. Assim entram
  também as datas que este aparelho gerou sozinho, sem rede, **antes** da ação (N2 do re-review): o outro aparelho gerou
  as mesmas, com outro id; as daqui voltam `conflict` (duplicadas) e são descartadas, e as de lá são as que ficam.
  Elas recebem o que a ação teria feito: **saem** se ficaram além
  do fim da repetição (encerrada, data final, metade antiga de "esta e as próximas": a regra nova gera essas datas) ou fora
  do ritmo novo; senão **ganham os campos que o usuário mudou** na regra (descrição, valor, conta, categoria), como em
  editar "todas". São gravações `auto`, as alterações **e as exclusões**: se alguém mexeu nelas entre o acerto ser
  enfileirado e chegar ao servidor, fica a de lá, sem aviso (a pessoa não pediu essa gravação). Roda uma vez por ação,
  só com a fila vazia e só se a repetição não tem aviso; efetivadas nunca são tocadas.
- **Por que no app e não no servidor**: o servidor não guarda a versão anterior do documento, então só quem editou sabe
  qual era a base. Decidir lá exigiria mandar a base no push (campo novo, que o servidor anterior recusa, e uma forma
  canônica do documento igual nos dois lados) ou guardar histórico (migração de schema). No app não muda o protocolo: com o
  servidor anterior não existe `stale`, e o app anterior nunca o recebe (`staleRule` continua cobrindo quem não manda
  `base_rev`). `meta.basedocs` e `meta.merged` são ignorados pelo app anterior.

**Ação do usuário numa ocorrência duplicada (issue #41)**

Sem rede, o aparelho A gera uma ocorrência (id X) e o usuário age nela com "só esta": edita, efetiva ou exclui. O
aparelho B gera a mesma data (id Y) e envia antes. Na volta de A, a criação de X volta `conflict` (índice único), e as
operações do usuário sobre X iam junto: a edição também volta `conflict` (X não existe no servidor) e a exclusão é no-op
`ok`. Ficava Y, pendente, com o valor antigo, sem aviso. Agora:

- **No envio** (`db.settle`, `lost`): quando a criação **automática** (`auto`) de uma ocorrência volta `conflict` e a fila
  tem operação do **usuário** sobre ela (no mesmo lote ou nos seguintes), o app guarda em `meta.lost`
  (`id X → { base, data }`) a ocorrência como foi gerada (`base`) e como o usuário a deixou (`data`: o documento da última
  operação dele, ou `null` se excluiu). Sem operação do usuário nada é guardado: é só a duplicata de sempre, descartada em
  silêncio. Resposta perdida não muda nada: `conflict` não entra em `sync_ops`, então o reenvio volta `conflict` de novo.
- **Depois da sincronização completa** (`sweepLost`, com a fila vazia, antes de `sweepMerged`): o app procura a
  ocorrência que ficou, pela mesma `recurrence_id` e mesma data de `base`.
  - Se ela está **como foi gerada** (igual a `base`, campo a campo), recebe o resultado do usuário, como uma gravação
    normal dele: upsert com `data`, ou exclusão, com `base_rev` (o rev que o acerto **leu**, como em
    `extendRecurrences`: um pull entre a leitura e a gravação não muda a base). Se ela mudar no outro aparelho antes de
    essa gravação chegar, o servidor responde `stale` e vira o aviso de sempre.
  - Se ela **mudou** lá (foi efetivada, editada, ou nasceu de uma regra com outro valor), **nada é gravado**: a versão
    do usuário vira aviso em *Mais › Mudou em outro aparelho*, com as duas saídas ("Usar a minha"/"Excluir" ou "Deixar
    como está").
  - Nada a fazer se ela já está como o usuário deixou (os dois efetivaram no mesmo dia), se não existe mais, ou se X
    acabou entrando sozinha (o usuário a moveu para uma data livre ou para outra repetição).
- **Uma vez só**: a marca sai no fim do acerto (na mesma transação que registra os avisos), aplicando ou não. Nunca cria
  lançamento: só grava no id que já existe, então não há segunda ocorrência na mesma data.
- `meta.lost` é local (não vai no push nem em documento; o app anterior ignora) e some em "começar do zero" e no wipe.
  Numa ressincronização completa (409) ela **fica**: não descreve a fila, e a comparação com `base` continua valendo
  sobre a cópia trocada. A ocorrência em que o usuário agiu também não sai da fila no 409 (ver `replaceAll`).
- Sem mudança no servidor nem no protocolo. Não vale para lançamento avulso, parcela e transferência (nunca voltam
  `conflict`), nem para fila gravada pela versão anterior do app (sem a marca `auto`).

⚠️ **Limitações**: (1) o acerto só roda no aparelho que agiu, depois de uma sincronização completa; até lá a ocorrência
que ficou aparece como nasceu. (2) Ocorrência **movida de data** sem rede entra sozinha na data nova e a do outro
aparelho fica na data antiga: são duas, visíveis, e a pessoa exclui a que sobra. (3) Com edição da repetição inteira e
ação "só esta" na mesma ocorrência, o acerto da repetição (`sweepMerged`) espera a sincronização seguinte. Na ordem
inversa (a repetição foi editada sem rede **antes** de a ocorrência nascer), a edição volta conflito falso e é reenviada;
a criação de X espera por ela na fila, e **todas** as operações do usuário sobre X esperam junto (`held` em `sync.js`,
B1 do review do PR #43: a exclusão não tem `data`, volta `ok` e, se saísse da fila antes, o acerto aplicaria só o que
veio antes dela). Se a edição mudou só a data final, a ação é aplicada em Y; se mudou valor, descrição, conta ou
categoria, X nasceu diferente de Y e a ação vira **aviso** (de alteração ou de exclusão), não aplicação direta. (4) Ocorrência
pendente gerada além do encerramento feito em outro aparelho continua descartada com a edição (não há ocorrência que
tenha ficado; ver limitação (2) de "Regra de recorrência escrita por cópia antiga"). (5) Marca presa (o envio de A fechou
e o pull caiu): o acerto procura a ocorrência por repetição e data, então, se nesse intervalo B **exclui Y e move outra
ocorrência para a mesma data**, a ação de A vale nela, sem aviso; se B **só exclui Y**, a edição de A some sem aviso
(no resto do app isso seria "foi excluído em outro aparelho"). Muito improvável.

**Compatibilidade**

| | servidor com #26 | servidor anterior (rollback) |
|---|---|---|
| **app com #26** | `base_rev` por operação; `stale` | o 400 de campo desconhecido cita `base_rev`: o app reenvia o **mesmo lote** sem o campo e segue na regra antiga até o fim do envio; a fila não vira "recusado" |
| **app anterior (em cache)** | não manda `base_rev`: tudo como antes (`rev`/`data` a mais na resposta são ignorados; nunca recebe `stale`) | como antes; a fila que o app novo tenha gravado não leva campo novo |

Sem migração de schema. O app anterior lendo dados gravados pelo novo: o `rev` na cópia local é ignorado (e some na próxima
gravação: rev desconhecido, regra antiga), e um aviso de conflito aparece como recusado comum (descartar relê do servidor).

⚠️ **Limitações** da detecção de conflito:
(a) É por documento inteiro. Editar campos diferentes do mesmo item em dois aparelhos gera aviso, e "Usar a minha" regrava todos
os campos do aparelho (a lista de campos diferentes fica à vista). Mescla por campo ficou de fora.
(b) Ações que gravam vários documentos (editar "todas", mudar o dia, "esta e as próximas", excluir categoria) são julgadas
documento a documento: os que estavam em dia são aplicados e cada um dos outros vira um aviso. Não há "resolver todos" nem
agrupamento por ação. **Pior caso**: um aviso por documento da ação que mudou no outro aparelho, ou seja, 1 (a repetição)
mais uma por pendente dela. Medido no review: editar "todas" offline numa mensal que o outro aparelho encerrou dá **13**
avisos (1 "mudou em outro aparelho" + 12 "foi excluído em outro aparelho"); numa semanal, cerca de **53**; numa diária,
cerca de **370** (o horizonte é de 12 meses). Excluir categoria: até um por lançamento, repetição ou subcategoria dela que
mudou lá; com "Deixar como está" na categoria ela fica, mas os lançamentos que estavam em dia já a perderam.
(c) **Resolvida em parte** (ver "Conflito falso de repetição"): a extensão automática de outro aparelho não vira mais aviso.
Sobra: (c1) a mescla só existe quando o app guardou a base da edição (cópia local com `rev`; fila gravada por esta versão);
(c2) acontece uma vez por operação: se a regra subir de `rev` de novo entre o `stale` e o reenvio, mesmo que só por outra
extensão, vira aviso; (c3) as ocorrências que o outro aparelho gerou só são acertadas pelo aparelho que editou, na
sincronização completa seguinte; até lá ficam como nasceram (valores antigos, ou além do fim da repetição). O acerto
**não distingue** uma ocorrência dessas que alguém editou à mão no outro aparelho depois da ação (valor próprio, nota):
se ela continua pendente, os campos que a ação mudou na regra são aplicados por cima (os outros, como a nota, ficam), ou
ela sai se ficou além do fim, sem aviso. É o mesmo que editar "todas" faz com as pendentes locais, só que aqui a edição
manual é posterior. Só escapa a que mudar no servidor entre o acerto ser enfileirado e enviado (aí a gravação `auto`
volta `stale` e é descartada); (c4) uma ocorrência dessas que o usuário do outro aparelho moveu de data à mão é
tratada como as outras (sai, se ficou além do fim ou fora do ritmo novo); (c5) num conflito **verdadeiro** de repetição
cuja ação gravou outros documentos, a mudança fica pela metade até a pessoa escolher, e os dois aparelhos continuam
estendendo a regra do servidor: com "esta e as próximas" isso dá a mesma data nas duas repetições (a antiga, ainda sem
data final, e a nova) enquanto o aviso espera. "Usar a minha" tira as pendentes além do fim; (c6) "Deixar como está"
**não conserta** a metade que faltou: a pessoa refaz a mudança (o texto do aviso diz). Num "esta e as próximas", refazer
é pôr a data final na repetição antiga (tela de Repetições) ou encerrá-la; (c7) o corte do acerto vem de `sgu`, que só
é renovado quando a versão do servidor é gravada na cópia local: entre o `ok` de um envio e o pull seguinte ele pode
estar um passo atrás, e o acerto olha também ocorrências que este aparelho já tinha (a ação já passou por elas; só muda
alguma coisa se a pessoa editou uma delas à mão depois da ação, ou se a ação valia "a partir de" uma data posterior a elas);
(c8) no caso do mesmo dia (issue #39) o acerto só alcança o que chegou **depois** da confirmação da edição (`had`). Se
as ocorrências do outro aparelho já estavam na cópia local antes disso, elas ficam como nasceram, como era antes da
correção. São duas janelas, as duas medidas no review do PR #40: a ressincronização completa (409) feita antes do envio
(aparelho parado além do GC de tombstones, que abriu sem rede, editou, e o outro abriu no mesmo dia); e a edição feita
**durante uma sincronização em andamento, entre o push e o pull** (o aparelho estendeu sem rede, a rede volta, o push
sobe a extensão e a pessoa edita antes de o pull ser aplicado: a edição é marcada `ext`, o pull traz as gêmeas e, na
confirmação seguinte, elas já entram em `had`). No fluxo comum (fila inteira enviada antes do pull, mesmo em vários
lotes) nenhuma das duas acontece. E cópia local sem `sgu` (versão anterior do app) não dispara o acerto;
(c9) o acerto só completa ações feitas na **repetição**. Ação "só esta" (editar, efetivar, excluir) numa ocorrência
nascida na extensão sem rede, cuja data o outro aparelho também gerou, ainda se perde sem aviso: as operações voltam
`conflict`, a cópia daqui é descartada e fica a do outro aparelho, pendente e com o valor antigo (issue #41).
(d) A base é a da cópia local na hora de salvar, não a da tela aberta. Se a alteração de outro aparelho chega por sync com o
formulário do mesmo item aberto, salvar grava por cima sem aviso.
(e) Sem base conhecida vale "último vence": app anterior em cache, fila gravada por ele, e o que for editado depois da
atualização e antes do 1º pull completo.
(f) Ocorrências que a cópia antiga gerou antes de receber a edição da regra entram com os valores antigos (criação não tem
base). A regra não é mais sobrescrita, mas esses lançamentos ficam para corrigir à mão.
(g) Servidor restaurado de backup: os `rev` do aparelho são de outra linha do tempo até ele refazer o pull; nesse intervalo a
comparação pode não acusar nada (equivale ao comportamento anterior).
(h) O aviso existe só no aparelho que perdeu. Descartá-lo ("Deixar como está") apaga a versão dele, por escolha.

**Regra de recorrência escrita por cópia antiga** (issue #29). Um aparelho que fica semanas sem abrir estende as
recorrências com a regra que tem: regrava o documento inteiro, sem o encerramento que outro aparelho fez, e gera ocorrências nela.
Desde a issue #26 o app novo manda `base_rev`: a regravação da regra feita sobre a cópia antiga volta `stale` e é descartada
inteira (seção anterior). A mescla por cursor descrita abaixo (`staleRule`) ficou **só para operação sem `base_rev`** (app
anterior em cache, fila antiga, cópia ainda sem `rev`); a barreira das ocorrências pendentes (`pastEnd`) continua por cursor
para todos, porque criação de ocorrência não tem base própria.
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
- Quem está em dia (cursor ≥ `rev` da regra, ou `base_rev` igual ao `rev` dela) grava o que quiser: tirar ou adiar a data final
  e reativar continuam valendo.

⚠️ **Limitações**: (1) **resolvida para o app com `base_rev` (issue #26)**: a base é por documento e acompanha a própria
escrita do aparelho (o `ok` devolve o `rev`), então afrouxar a regra vale mesmo com o cursor atrás. O que segue vale só para
operação sem `base_rev`: o cursor é por app, não por documento, e fica **atrás da própria escrita** do aparelho mais vezes do que
parece: sempre que o pull seguinte ao push não completa (app fechado ou rede caindo entre os dois), em lotes diferentes do mesmo
envio (fila com mais de 200 operações, ou resposta perdida e reenvio), e o cursor gravado volta a 0 depois de qualquer
`conflict`/`gone`/`rejected` ou de descartar um recusado, até o próximo pull (que vem depois do push). Nesse intervalo o aparelho
é tratado como cópia antiga da regra que ele mesmo acabou de gravar: **afrouxar a regra (tirar ou adiar a data final, reativar)
é desfeito em silêncio** (o push responde `ok`, vale o mais restritivo, e uma pendente nova além do fim antigo volta `conflict`
e é descartada). Hoje nenhum fluxo do app afrouxa uma regra (editar valor/descrição passa normalmente: só os três campos são
mesclados), mas "tirar/adiar a data final" (issue #33) cai nisso.
(2) Lançamento pendente que a cópia antiga gerou além do encerramento **e** o usuário editou offline sem efetivar é descartado junto.
(3) Servidor restaurado de backup: o app reenvia tudo com cursor 0, então a regra fica com o encerramento mais restritivo entre o
backup e o aparelho, e não é recriado um pendente que o usuário moveu para depois do fim da regra nem **nenhum** pendente de
regra desativada, com ou sem data final, mesmo com data até o `end_date`: uma atrasada de regra encerrada ("encerrar" deixa as
atrasadas pendentes) ou uma efetivada de repetição excluída que o usuário "desefetivou", que o backup não tinha, não voltam.
(4) App novo contra servidor antigo (rollback): só a camada do app vale; a extensão feita offline segue sem proteção, como antes
(e sem `base_rev`: o app reenvia o lote sem o campo, ver a matriz de compatibilidade).
(5) Efetivado nunca é barrado. Se o usuário efetiva offline uma ocorrência que a cópia antiga gerou além do encerramento e a
regra tinha sido dividida ("editar esta e as próximas" em outro aparelho), a regra nova já tem a pendente dela na mesma data:
ficam **uma efetivada (regra antiga) e uma pendente (regra nova) no mesmo dia**. Nada do usuário se perde e as duas aparecem
na lista; quem sobra é excluído à mão.
(6) Aparelho parado além da retenção do GC (ver "Limpeza de tombstones"): o push dá 409, a cópia local é trocada e a fila sobe
com o cursor **novo**, então a proteção do servidor não atua. O app tira da fila, na troca, a extensão automática das
recorrências (e a refaz depois, sobre a regra do servidor), mas **não** tira o que o usuário gravou. **Resolvido pela issue #26**:
a edição offline da regra (documento inteiro, feito sobre a cópia antiga) sobe com a base antiga, volta `stale` e vira aviso
de conflito; o encerramento do outro aparelho fica. **Continua**: uma pendente gerada pela extensão que o usuário editou sem
efetivar entra mesmo além do fim (criação não tem base), e a regra gravada sem `base_rev` (fila de versão anterior do app, sem
a marca `auto`, ou app antigo em cache, que estende ao abrir) regrava sem o encerramento. Efeito colateral de tirar a extensão da fila: a regra
do servidor tem `generated_until` menor e a extensão refeita gera de novo as datas, então uma ocorrência gerada pela extensão
que o usuário **excluiu** offline volta, e uma que ele **mudou de data** offline fica duplicada (a movida e uma nova na data
original); nada se perde, sobra excluir à mão. A corrida do `extendRecurrences` (ler as regras, e uma troca ou atualização da
cópia local commitar antes da gravação) foi **resolvida pela issue #26**: a regravação leva a base da regra que foi lida, o
servidor responde `stale` e o app fica com a regra do servidor.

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

**No app** (`frontend/src/lib/`): `db.js` (IndexedDB: `entities` com o `rev` de cada documento, `outbox`, `meta`; grava dado,
operação e a base dela na mesma transação), `sync.js` (push → pull; offline não é erro), `session.js` (de quem é o token e a cópia local), `uuid.js` (UUIDv7).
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
