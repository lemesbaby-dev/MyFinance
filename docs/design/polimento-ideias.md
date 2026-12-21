# Polimento: movimento, acabamento e deleite

Backlog de ideias para deixar o app mais fluido e bonito. Levantado em 21/12/2026 por três análises
(movimento, visual, deleite). Regras para todas: só recursos nativos (Svelte `transition`/`motion`/`animate`,
CSS, View Transitions, SVG inline), só tokens, testar claro/escuro/daltônico, respeitar movimento reduzido.

Esforço: P pequeno, M médio, G grande.

## Já existe

Tokens `--dur-*`/`--ease-*` que zeram com `prefers-reduced-motion`; sheet anima ao abrir; Switch e Skeleton
animados; trilha do hero anima; `tabular-nums`; tema claro/escuro e daltônico; UI otimista (IndexedDB primeiro).

## Pré-requisito técnico

`Tween` e as transições do Svelte rodam em JS e ignoram os tokens de CSS. Exportar `reduced`
(`matchMedia('(prefers-reduced-motion: reduce)')`) em `ui/logic.js` e passar `duration: reduced ? 0 : …`.

## Fase 1 — fluidez com patches pequenos

| # | Ideia | Onde | Como | Esforço |
|---|---|---|---|---|
| 1 | Saldo contando até o novo valor | `Money`, `BalanceHero`, `Stat` | `Tween` com `cubicOut` ~300ms; `aria-label` com valor final | P |
| 2 | Efetivar com confirmação | `ListRow`, `Month` | `{#key state}` + `scale` no selo, linha esmaece, `navigator.vibrate?.(10)`, toast "Efetivado · Desfazer" | P |
| 3 | Excluir com desfazer | `Month` (`removeOne`) | exclui na hora, toast "Excluído · Desfazer" (8 s); `confirmDialog` só para escopo de recorrência | P |
| 4 | "Lançamento salvo · Desfazer" | `TxForm` | toast após salvar; desfazer novo = `deleteTx`, edição = regrava o anterior | P |
| 8 | Troca de mês com direção | `MonthNav`, `Month` | `{#key month}` + `in:fly={{ x: dir*24 }}` | P |
| 10 | Sheet anima ao fechar | `Sheet` | `in/out:fly` no painel, `fade\|global` no fundo | P |
| 11 | Toque nos botões | `Button`, `IconButton`, `TabBar` | `:active { transform: scale(.97) }` | P |
| — | Toast entra e sai | `ToastHost` | `{#key cur.id}` + `in:fly`/`out:fade` | P |
| — | Barras de categoria sem salto | `ProgressBar` | `transition: width` como no hero | P |

## Fase 2 — velocidade e identidade

| # | Ideia | Onde | Como | Esforço |
|---|---|---|---|---|
| 5 | Lembrar última escolha e sugerir categoria | `TxForm`, `TextInput` | `localStorage` `mf.last`; `<datalist>` com descrições anteriores | P/M |
| 6 | Ícone próprio por categoria | `ListRow`, `CategoryBar`, `icons.js` | ~10 ícones de traço; mapa em `logic.js`; vigiar orçamento de JS | M |
| 9 | Profundidade e hero "pôr do sol" | `Card`, `BalanceHero` | usar `--card-shadow`; token `--hero-bg` com gradiente suave; conferir contraste | P |
| 13 | Ponto de sincronização | `Header` | ponto que pulsa ao sincronizar; banner só para offline/erro | P |
| 14 | Fechamento do mês positivo | `Month` | "Outubro fechou com +R$ 812,40. Bom mês." em mês passado com resultado > 0 | P |
| 15 | Atalhos no desktop | `Month` | `N` novo, `←`/`→` mês; ignorar com foco em input | P |
| — | "Tudo sincronizado" após offline | `App` | toast único quando pendências caem de >0 a 0 | P |
| — | Estado vazio com ação | `EmptyState`, `Month` | "Nada por aqui ainda" + "Novo lançamento" | P |

## Fase 3 — itens chamativos

| # | Ideia | Onde | Como | Esforço |
|---|---|---|---|---|
| 7 | Contas como cartão de banco | `Accounts` | `aspect-ratio: 1.586`, gradiente da cor da conta, AA nas duas pontas | M |
| 16 | Tab bar flutuante com vidro | `TabBar`, `App` | pílula, `backdrop-filter`, fallback sólido e `prefers-reduced-transparency` | M |
| 17 | Sparkline do saldo e rosca de gastos | hero, `CategoryBar` | SVG `polyline` / `stroke-dasharray`; `role="img"` com resumo | M |
| 18 | Pílula deslizante no Segmented | `Segmented` | um `thumb` com `translateX` | M |
| 19 | Ilustrações nos estados vazios e primeiro lançamento | `EmptyState`, `FirstRun` | 3–4 SVGs com `currentColor`; flag `mf.firstTx` | M |
| 12 | Listas fluidas | `Month`, `Accounts`, `Categories` | `animate:flip` + `transition:slide` | M |
| — | Troca de aba com View Transition | `App` | `document.startViewTransition?.()`, pular com movimento reduzido | P |
| — | Cor de destaque escolhida | Mais › Aparência | `data-accent` trocando `--brand*`, opções validadas no `contraste.mjs` | M |
| — | `theme-color` segue o tema escolhido | `theme.js` | atualizar `meta[name=theme-color]` ao trocar | P |

## Fase 4 — gestos (testar em aparelho real)

| # | Ideia | Onde | Como | Esforço |
|---|---|---|---|---|
| 20 | Deslizar linha para efetivar/excluir; puxar sheet para fechar; deslizar lista para trocar mês | `ListRow`, `Sheet`, `Month` | Pointer Events, `touch-action: pan-y`, `Spring` para voltar; menu ⋯ continua como caminho acessível | G |

## Descartados

Temas sazonais, emoji como padrão, confete, som. Fogem do tom do app (`voz-e-microcopy.md`) ou custam mais do
que entregam.
