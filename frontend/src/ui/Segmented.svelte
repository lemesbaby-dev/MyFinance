<script>
  // options: [[valor, rótulo], ...]. Grupo de botões aria-pressed (mesmo contrato do More › Aparência). Um thumb só desliza até o escolhido.
  let { options, value = $bindable(), label, onchange } = $props();
  const i = $derived(options.findIndex(([v]) => v === value));
</script>

<div class="ui-seg" role="group" aria-label={label} style:--n={options.length} style:--i={i}>
  {#if i >= 0}<span class="thumb" aria-hidden="true"></span>{/if}
  {#each options as [v, text] (v)}
    <button type="button" class:on={value === v} aria-pressed={value === v} onclick={() => { value = v; onchange?.(v); }}>{text}</button>
  {/each}
</div>

<style>
  .ui-seg { position: relative; display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; padding: var(--space-1); background: var(--surface-sunken); border-radius: var(--radius-2); }
  .thumb { position: absolute; top: var(--space-1); bottom: var(--space-1); left: var(--space-1); width: calc((100% - 2 * var(--space-1)) / var(--n)); box-sizing: border-box; background: var(--surface-raised); border: var(--bw-1) solid var(--border-subtle); border-radius: var(--radius-1); transform: translateX(calc(var(--i) * 100%)); transition: transform var(--dur-base) var(--ease-out); }
  button { position: relative; min-height: var(--tap); border: 0; border-radius: var(--radius-1); background: transparent; font: var(--fw-bold) var(--fs-2) var(--font-text); color: var(--text-muted); transition: color var(--dur-base) var(--ease-out); }
  button.on { color: var(--text-strong); }
  button:focus-visible { outline: var(--bw-2) solid var(--focus-ring); outline-offset: var(--bw-2); }
</style>
