<script>
  import CategoryDot from './CategoryDot.svelte';
  import ProgressBar from './ProgressBar.svelte';
  import Money from './Money.svelte';
  import { moneyText } from './money.js';
  import { pct, catIndex, catGlyph } from './logic.js';
  // items: [{label, cents, n (1..10), glyph}]. Largura relativa à maior; rótulo = participação no total. kind: cor/sinal do valor.
  let { items = [], kind = 'expense' } = $props();
  const total = $derived(items.reduce((s, x) => s + Math.max(0, x.cents), 0));
  const max = $derived(Math.max(0, ...items.map((x) => x.cents)));
  const share = (c) => Math.round(pct(c, total));
  // Rosca: circunferência 100 (r = 100/2π), arcos com folga GAP entre si; começa no topo. As barras seguem sendo a fonte acessível.
  const GAP = 0.6; // ~2px na largura da rosca
  const arcs = $derived.by(() => {
    const list = items.filter((x) => x.cents > 0), gap = list.length > 1 ? GAP : 0;
    let at = 0;
    return list.map((x) => {
      const len = (x.cents / total) * 100;
      const arc = { n: catIndex(x.n), dash: `${Math.max(0, len - gap)} ${100 - Math.max(0, len - gap)}`, off: 25 - at };
      at += len;
      return arc;
    });
  });
</script>

<div class="wrap">
{#if total > 0}
  <div class="donut">
    <svg viewBox="0 0 42 42" aria-hidden="true">
      {#each arcs as a}<circle cx="21" cy="21" r="15.9155" style:stroke="var(--cat-{a.n})" stroke-dasharray={a.dash} stroke-dashoffset={a.off} />{/each}
    </svg>
    <div class="mid"><small>Total</small><Money cents={total} {kind} /></div>
  </div>
{/if}
<ul class="bars">
  {#each items as it (it.label)}
    <li>
      <div class="h">
        <span class="l"><CategoryDot n={it.n} glyph={it.glyph ?? catGlyph(it.label)} size="sm" />{it.label}</span>
        <span class="v"><small>{share(it.cents)}%</small><Money cents={it.cents} {kind} /></span>
      </div>
      <ProgressBar value={it.cents} {max} color="var(--cat-{catIndex(it.n)})" label="{it.label}: {share(it.cents)}% do total, {moneyText(it.cents, kind)}" />
    </li>
  {/each}
</ul>
</div>

<style>
  .wrap { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-4); }
  .donut { position: relative; flex: none; width: calc(var(--space-16) * 2.5); margin-inline: auto; }
  svg { display: block; width: 100%; }
  circle { fill: none; stroke-width: 4; }
  .mid :global(.ui-money) { font-size: var(--fs-2); }
  .mid { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; gap: var(--space-1); }
  .bars { flex: 1 1 calc(var(--space-16) * 4); list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-3); }
  .h { display: flex; justify-content: space-between; align-items: center; gap: var(--space-2); margin-bottom: var(--space-1); font: var(--fw-bold) var(--fs-2)/var(--lh-tight) var(--font-text); color: var(--text-strong); }
  .l { display: flex; gap: var(--space-2); align-items: center; min-width: 0; }
  .v { display: flex; gap: var(--space-2); align-items: baseline; flex: none; }
  small { font-size: var(--fs-1); color: var(--text-muted); font-weight: var(--fw-bold); }
</style>
