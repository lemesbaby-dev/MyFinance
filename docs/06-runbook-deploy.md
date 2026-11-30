# Runbook de deploy — MyFinance

Produção: `https://<DOMINIO>`, numa VM Linux acessada por SSH (`<HOST_SSH>`).
Stack isolada de outros serviços da VM: compose próprio, rede própria, **nenhuma porta publicada no host**.

> Valores reais (domínio, host, usuário, caminhos, bucket, horários) ficam **fora do repositório** — o repo é público.
> Substitua os `<PLACEHOLDERS>` pelos valores do seu ambiente (guarde-os num gerenciador de senhas ou no `~/.ssh/config`).

| Placeholder | O que é |
|---|---|
| `<HOST_SSH>` | alias SSH da VM (definido em `~/.ssh/config`) |
| `<APP_DIR>` | pasta do app na VM; o código fica em `<APP_DIR>/src` |
| `<DOMINIO>` | domínio público do app |
| `<VOLUME_DADOS>` | volume Docker com o SQLite (`docker volume ls`) |

| Item | Valor |
|---|---|
| Containers | `financas-app` (Go + front estático, porta 8080 interna) e `financas-cloudflared` (túnel) |
| Código na VM | `<APP_DIR>/src` (**não é clone git**: é cópia do `main`) |
| Compose | `<APP_DIR>/src/deploy/docker-compose.yml` |
| Segredos | `<APP_DIR>/src/deploy/.env` (ver `.env.example`/README) — nunca versionar |
| Dados | volume `<VOLUME_DADOS>` montado em `/data` (`/data/financas.db`, SQLite) |
| Backup | cron diário → `<APP_DIR>/backups`, log em `<APP_DIR>/backup.log`, cópia externa em bucket S3 (credenciais em `<APP_DIR>/backup.env`) |
| Health | `GET /api/health` (healthcheck do container, 30s) |

## 1. Antes de subir

- PR mergeado no `main`; CI verde.
- Local, em `frontend/`: `npm test`, `npm run lint:css`, `npm run build` passam.
- Mudou schema? As migrações rodam sozinhas ao subir (`PRAGMA user_version`). Binário antigo **se recusa** a abrir banco mais novo, então rollback de código com migração exige restaurar backup (seção 5).

## 2. Deploy

Da sua máquina, na raiz do repo:

```bash
git fetch && git checkout main && git pull
ssh <HOST_SSH> 'docker tag financas:local financas:rollback || true'   # guarda a imagem atual (no 1º deploy ainda não existe: o || true evita erro)
git archive origin/main | ssh <HOST_SSH> 'tar -x -C <APP_DIR>/src'
ssh <HOST_SSH> 'cd <APP_DIR>/src/deploy && docker compose up -d --build financas'
```

Só o serviço `financas` é recriado; o `cloudflared` continua de pé. `.env` e o volume de dados não são tocados
(o `tar` só sobrescreve arquivos do repo; `.env` não está nele).

> Arquivo **removido** do repo não é apagado na VM pelo `tar`. Se isso importar (ex.: arquivo que entra no `COPY` do build), apague-o à mão.

## 3. Verificação

```bash
ssh <HOST_SSH> 'docker ps --format "{{.Names}} {{.Status}}" | grep financas'   # esperar (healthy) em ~50s
ssh <HOST_SSH> 'docker logs --tail 20 financas-app'                            # "ouvindo em 0.0.0.0:8080"
curl -s -o /dev/null -w "%{http_code}\n" https://<DOMINIO>/                    # 200
curl -s https://<DOMINIO>/ | grep -o 'assets/index-[^"]*'                      # hash do bundle mudou
```

Depois, abra o site, entre com o Google e confira a tela alterada. `(health: starting)` nos primeiros ~30s é normal.

## 4. Backup manual (antes de mudança arriscada)

```bash
ssh <HOST_SSH> 'set -a; . <APP_DIR>/backup.env; set +a; CONTAINER=financas-app BACKUP_DIR=<APP_DIR>/backups <APP_DIR>/src/scripts/backup.sh'
```

Termina com `enviado para s3://…` quando a cópia externa foi confirmada no bucket; qualquer `FALHA:` é erro real.

## 5. Rollback

**Só código** (sem migração nova):

```bash
ssh <HOST_SSH> 'docker tag financas:rollback financas:local && cd <APP_DIR>/src/deploy && docker compose up -d --no-build financas'
```

Isso funciona porque o compose usa `image: financas:local` junto de `build:` e o `--no-build` sobe a imagem já tagueada em vez de reconstruir. Lembre de também voltar os arquivos em `<APP_DIR>/src` (`git archive <commit-bom> | ssh … tar -x`), senão o próximo `--build` reaplica a versão ruim.

**Com migração de schema ou dado corrompido:** restaurar o backup mais recente.

1. `ssh <HOST_SSH> 'cd <APP_DIR>/src/deploy && docker compose stop financas'`
2. Escolha o arquivo em `<APP_DIR>/backups` (ou no bucket) e valide, na VM: `ssh <HOST_SSH> 'BACKUP_DIR=<APP_DIR>/backups <APP_DIR>/src/scripts/restore-test.sh'`.
3. Copie-o para `/data/financas.db` do volume, com o container parado (ex.: `docker run --rm -v <VOLUME_DADOS>:/data -v <APP_DIR>/backups:/b alpine sh -c 'rm -f /data/financas.db-wal /data/financas.db-shm && cp /b/<arquivo>.db /data/financas.db'`). O SQLite roda em modo WAL: sobras de `-wal`/`-shm` do banco antigo, se mantidas, seriam reaplicadas sobre o arquivo restaurado e o corromperiam — por isso o `rm -f`.
4. Faça o rollback de código e suba: `docker compose up -d --no-build financas`.

Dados feitos após o backup são perdidos; clientes offline reenviam o que tinham pendente ao reconectar.
Exceção: a release do GC de tombstones (seção 8) não tem volta limpa nem com backup.

## 6. Problemas comuns

| Sintoma | Causa provável | Ação |
|---|---|---|
| Site 502/1033 | `financas-cloudflared` caído ou `TUNNEL_TOKEN` errado | `docker logs financas-cloudflared`; `docker compose up -d cloudflared` |
| Login Google falha | `GOOGLE_CLIENT_ID`/`ALLOWED_ORIGINS` no `.env` não batem com o domínio | corrigir `.env` e recriar `financas` |
| Container reinicia | binário mais velho que o banco, ou `.env` ausente | `docker logs financas-app`; ver rollback com schema |
| Limite de requisições atinge todo mundo | `TRUSTED_PROXY` não cobre o IP do cloudflared | conferir a sub-rede da rede `internal` no compose |
| Build falha na VM | disco cheio / cache | `df -h`; `docker builder prune` (cuidado: a VM pode rodar outros serviços) |

## 7. Regras

- Nada de `docker system prune`/`down -v`: a VM é compartilhada e `-v` apaga o volume de dados.
- Mexa só em recursos com prefixo `financas-`.
- Nunca imprimir nem commitar o `.env`, tokens, chaves ou credenciais do bucket.
- `TOMBSTONE_RETENTION_DAYS` (padrão 180; `0` desliga; máximo 36500): valor inválido ou acima do máximo e o servidor não sobe.

## 8. Release do GC de tombstones (issue #25): só para frente

Esta release traz a migração v3 (`users.gc_rev`) e muda o protocolo de sync: o app novo manda `cursor` no corpo do push e
grava a marca `create` nos itens da fila.

**Não há rollback limpo.** Voltar o código já exige restaurar backup (migração, seção 5), e mesmo assim os aparelhos que já
receberam o app novo perdem a fila: o servidor antigo recusa campo desconhecido (400), o app divide o lote até 1 operação e
cada alteração pendente sai da fila como **recusada**. As criações e edições continuam na cópia local do aparelho (a pessoa
precisa salvar de novo, uma a uma); as exclusões pendentes são desfeitas pelo pull seguinte. Recarregar com o app antigo não
resolve: os itens já gravados na fila levam a marca `create` e têm o mesmo destino. Se der problema, **corrija para frente**
(novo deploy), não volte.

Ordem recomendada:

1. **Antes**: backup manual (seção 4) e, na VM, veja a exclusão mais antiga guardada:

   ```bash
   ssh <HOST_SSH> 'docker exec financas-app sqlite3 /data/financas.db "SELECT MIN(deleted_at) FROM entities WHERE deleted_at IS NOT NULL"'
   ```

   Vazio, ou data com menos de ~150 dias: o primeiro GC não remove nada, ninguém ganha marco na subida e o app novo tem
   tempo de chegar a todos os aparelhos antes de qualquer 409. Suba normalmente (seção 2).
2. **Se houver exclusão com mais de ~150 dias**: suba com `TOMBSTONE_RETENTION_DAYS=0` no `.env`. A migração roda e o
   servidor já aceita `cursor`, mas a limpeza fica desligada e ninguém recebe 409. Ligue 2 a 4 semanas depois (remova a
   linha ou ponha `180`, e recrie o serviço `financas`), quando os aparelhos já tiverem o app novo.
3. **Ao ligar**, confira o log da limpeza (ela roda na subida e 1x por dia; sem linha no log = nada a remover):

   ```bash
   ssh <HOST_SSH> 'docker logs financas-app 2>&1 | grep "gc de tombstones"'   # "gc de tombstones: N removidos"
   ```

   Quem é afetado na hora: só usuários com exclusão mais velha que a retenção e, entre eles, só aparelhos ainda com o app
   antigo. Neles a sincronização para (envio e recebimento) com "Atualize o app: feche e abra de novo."; a fila fica intacta
   e fechar e abrir o app com rede já traz a versão nova, que refaz a cópia local sozinha.
4. **Rollback**: não há (ver acima).

## 9. Release do conflito por `base_rev` (issue #26)

Sem migração de schema e sem variável nova. Front e servidor sobem na mesma imagem (seção 2): não há ordem entre eles.
O protocolo é aditivo: o app novo manda `base_rev` por operação e o servidor responde `stale` quando o documento mudou
depois disso; quem não manda `base_rev` (app antigo em cache) segue exatamente como antes.

O que esperar depois de subir:

- Em cada aparelho, a 1ª sincronização com o app novo **relê tudo uma vez** (`since=0`) para gravar o `rev` de cada
  documento na cópia local. É um pull maior, uma vez só. Usuário que já teve limpeza de tombstones (`gc_rev > 0`) recebe
  nessa releitura o 409 de sempre e o app troca a cópia local sozinho (a fila pendente é mantida).
- Até essa releitura terminar, o que for editado sobe sem `base_rev` (último documento vence, como antes).
- Conflito aparece para a pessoa em *Mais › Mudou em outro aparelho*, com os valores das duas versões e
  "Usar a minha" / "Deixar como está". O aviso só sai por um desses botões. "Deixar como está" nunca grava nada: se a
  mudança tinha ficado pela metade (aviso de repetição), a pessoa a refaz depois, e o texto do aviso diz isso.
- As repetições deixam de ser regravadas todo dia: a regra só sobe de `rev` quando nasce ocorrência nova.

Verificação além da seção 3, em dois aparelhos (ou duas abas anônimas) da mesma conta:

1. **Conflito de verdade**: deixe um offline, edite o mesmo lançamento nos dois, sincronize primeiro o que ficou online
   e depois o outro: o segundo mostra o aviso em Mais, com os dois valores, e o lançamento fica com a versão do primeiro
   até a pessoa escolher.
2. **Repetição estendida no outro aparelho não é conflito** (B1 do review do PR #38): com uma repetição mensal criada,
   deixe o aparelho A offline e nele edite a repetição (mude o valor de "todas", ou "esta e as próximas", ou "Encerrar
   repetição"). No aparelho B, abra o app num dia em que nasça a ocorrência seguinte (o dia do mês da repetição, ou
   depois dele, se o B não abriu desde o mês anterior; para forçar no mesmo dia, adiante a data do B em um mês). Volte a
   rede do A: **nenhum aviso** em Mais, a mudança vale inteira (a regra e todas as pendentes) e, depois de sincronizar os
   dois de novo, a ocorrência que o B gerou está com o valor novo (ou saiu, se a repetição foi encerrada ou dividida),
   sem data em dobro. Se o A **abriu o app sem rede antes de editar** (ele mesmo gera a ocorrência nova, e o B gera a
   mesma data), vale igual, com o B abrindo em dia posterior **ou no mesmo dia** do A (issue #39: no mesmo dia não há
   conflito nenhum, e o acerto roda assim mesmo). Para conferir o mesmo dia: A sem rede, abra o app num dia em que
   nasce ocorrência e edite a repetição; abra o B no mesmo dia; volte a rede do A e sincronize os dois: nenhuma data em
   dobro, nenhuma pendente com o valor antigo nem depois do fim. Conferido com o app real nos dois lados contra o
   servidor real em teste automatizado temporário (mensal, semanal, diária e anual); não foi conferido em dois
   aparelhos de verdade.
3. **"Deixar como está" não grava nada**: com o A offline, mude o valor de "todas" numa repetição com data final; no B,
   adie essa data final. Volte a rede do A: aviso em Mais, com "Valor" e "Data final". Toque em "Deixar como está": a
   data final e os lançamentos do B continuam lá, nos dois aparelhos, e "Tudo sincronizado" aparece sem nada por enviar.

**Rollback e nova subida**: enquanto o servidor antigo estiver no ar, o app antigo em cache regrava os documentos que
tocar **sem** `rev` na cópia local, e a marca de "cópia já carimbada" (`meta.revs`) continua ligada. Depois de subir a
versão nova outra vez, esses documentos sobem **sem `base_rev`** (último documento vence, sem aviso) até mudarem no
servidor e voltarem pelo pull com o `rev`. A direção é a segura (nada vira recusado, nada some além do que já sumia
antes da #26), mas a detecção fica desligada para eles em silêncio. Sobram entradas órfãs em `meta.bases`,
`meta.basedocs` e `meta.merged` do IndexedDB (o app antigo não as limpa); são inofensivas (`seq` não é reutilizado).

**Rollback: só código (seção 5), sem restaurar backup.** O app novo que ficar em cache recebe 400 no primeiro lote
(o servidor antigo recusa o campo `base_rev`), reenvia o mesmo lote sem o campo e segue; nada vira "recusado". A fila
gravada pelo app novo não leva campo novo (as bases ficam em `meta.bases` do IndexedDB), então o app antigo também a
envia. Avisos de conflito já gravados aparecem no app antigo como recusados comuns: "Descartar" relê o item do servidor.
