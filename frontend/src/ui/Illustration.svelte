<script>
  // Ilustração de estado vazio: os dois discos do ícone ("hoje" cheio → "previsto" vazado) + um elemento do contexto.
  // name: leaf (começo, mês vazio) | safe (contas) | calendar (repetições). Decorativa (aria-hidden); a cor vem da marca.
  let { name } = $props();
</script>

<svg class="ui-ill" viewBox="0 0 160 96" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">
  <ellipse class="bg" cx="80" cy="66" rx="72" ry="26" stroke="none" />
  <circle cx="52" cy="66" r="15" fill="currentColor" stroke="none" />
  <path d="M73 66h1" stroke-width="5" opacity=".85" />
  <circle cx="95" cy="66" r="11" stroke-width="5" />
  {#if name === 'leaf'}
    <path d="M95 55c0-10 4-18 12-23" /><path class="fg" d="M107 32c4-14 18-22 32-20c-2 14-14 24-32 20z" /><path d="M110 30l14-10" />
  {:else if name === 'safe'}
    <rect class="fg" x="104" y="12" width="40" height="34" rx="8" /><circle cx="124" cy="29" r="7" /><path d="M124 22v3M110 46v4M138 46v4" />
  {:else if name === 'calendar'}
    <rect class="fg" x="104" y="14" width="40" height="34" rx="7" /><path d="M104 25h40M114 9v9M134 9v9" /><circle cx="117" cy="36" r="3" fill="currentColor" stroke="none" />
  {/if}
</svg>

<style>
  .ui-ill { width: calc(var(--space-16) * 2.5); height: auto; color: var(--brand-strong); }
  .bg { fill: var(--brand-soft); }
  .fg { fill: var(--surface-raised); }
</style>
