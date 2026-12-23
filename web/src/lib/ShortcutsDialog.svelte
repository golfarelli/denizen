<script lang="ts">
	import { t } from '$lib/i18n';
	import { SHORTCUTS, formatKey } from '$lib/shortcuts';

	let { open = $bindable(false) }: { open?: boolean } = $props();

	let dialogEl: HTMLDialogElement;

	$effect(() => {
		if (open) dialogEl?.showModal();
		else dialogEl?.close();
	});
</script>

<!-- close fires asynchronously: `open` is already reset on cancel (Esc), and a late
     close from the previous time must not undo a reopen that happened meanwhile. -->
<dialog
	bind:this={dialogEl}
	oncancel={() => (open = false)}
	onclose={() => {
		if (!dialogEl.open) open = false;
	}}
	class="card shortcuts-dialog"
>
	<h2>{$t('shortcuts.heading')}</h2>
	<dl class="shortcuts-list">
		{#each SHORTCUTS as shortcut (shortcut.labelKey)}
			<dt>{$t(shortcut.labelKey)}</dt>
			<dd>
				{#each shortcut.keys as alternative, i}
					{#if i > 0}<span class="shortcuts-sep">{$t('shortcuts.or')}</span>{/if}
					{#each alternative.split(' ') as step, j}
						{#if j > 0}<span class="shortcuts-sep">{$t('shortcuts.then')}</span>{/if}
						{#each step.split('+') as key, k}
							{#if k > 0}+{/if}<kbd>{formatKey(key)}</kbd>
						{/each}
					{/each}
				{/each}
			</dd>
		{/each}
	</dl>
	<div class="dialog-actions">
		<button class="btn" onclick={() => (open = false)}>{$t('shortcuts.close')}</button>
	</div>
</dialog>
