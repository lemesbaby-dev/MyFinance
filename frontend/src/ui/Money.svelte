<script>
  import { Tween } from 'svelte/motion';
  import { cubicOut } from 'svelte/easing';
  import { moneyText } from './money.js';
  import { reduced } from './logic.js';
  // kind: income | expense | transfer | forecast | overdue | neutral. size: lg | md | sm. animate: conta até o novo valor (leitor de tela ouve só o final).
  let { cents, kind = 'neutral', size = 'sm', signed = true, animate = false } = $props();
  const tw = Tween.of(() => cents ?? 0, { duration: () => (animate && !reduced() ? 300 : 0), easing: cubicOut });
  const text = $derived(moneyText(cents, kind, signed));
</script>

{#if animate}
  <span class="ui-money {kind} {size}"><span aria-hidden="true">{moneyText(Math.round(tw.current), kind, signed)}</span><span class="sr">{text}</span></span>
{:else}
  <span class="ui-money {kind} {size}">{text}</span>
{/if}

<style>
  .ui-money { font-variant-numeric: var(--num-features); letter-spacing: var(--ls-tight); white-space: nowrap; color: var(--text-strong); }
  .lg { font: var(--money-lg-weight) var(--money-lg-size)/var(--money-lg-lh) var(--money-lg-font); }
  .md { font: var(--money-md-weight) var(--money-md-size)/var(--money-md-lh) var(--money-md-font); }
  .sm { font: var(--money-sm-weight) var(--money-sm-size)/var(--money-sm-lh) var(--money-sm-font); }
  .income { color: var(--color-income); } .expense { color: var(--color-expense); } .transfer { color: var(--color-transfer); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .forecast { color: var(--color-forecast); } .overdue { color: var(--color-overdue); }
</style>
