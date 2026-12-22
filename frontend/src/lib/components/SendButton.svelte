<script lang="ts">
	import type { Snippet } from 'svelte';
	import { primary } from './controls';

	interface Props {
		/** False when the site has no Pimlico key, so no operation can leave the page. */
		canSend: boolean;
		sending: boolean;
		disabled?: boolean;
		onclick: () => void;
		children: Snippet;
	}

	let { canSend, sending, disabled = false, onclick, children }: Props = $props();
	const id = $props.id();
</script>

<button
	type="button"
	{onclick}
	disabled={!canSend || sending || disabled}
	aria-describedby={canSend ? undefined : id}
	class="{primary} w-full sm:w-auto sm:min-w-44"
>
	{#if sending}Sending UserOp…{:else}{@render children()}{/if}
</button>
{#if !canSend}
	<p {id} class="mt-2 text-sm text-mute">Sending needs a Pimlico key, and this site has none.</p>
{/if}
