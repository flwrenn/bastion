<script lang="ts">
	let { link }: { link: string } = $props();

	let state = $state<'ready' | 'copied' | 'refused'>('ready');
	const address = $derived(new URL(link, location.href).href);

	async function copy() {
		try {
			await navigator.clipboard.writeText(address);
			state = 'copied';
		} catch {
			// The browser may keep the clipboard to itself. The visitor can still copy by hand.
			state = 'refused';
		}
	}
</script>

{#if state === 'refused'}
	<label>
		Copy this link:
		<input
			readonly
			value={address}
			{@attach (input) => {
				input.focus();
				input.select();
			}}
		/>
	</label>
{:else}
	<button type="button" onclick={copy}>{state === 'copied' ? 'Link copied' : 'Copy link'}</button>
	<span class="sr-only" role="status">{state === 'copied' ? 'Link copied' : ''}</span>
{/if}

<style>
	button {
		min-height: 36px;
		font-weight: 600;
		text-decoration: underline;
		text-underline-offset: 4px;
	}

	button:hover {
		color: var(--color-cobalt);
	}

	label {
		flex-basis: 100%;
		display: flex;
		align-items: center;
		gap: 8px;
		white-space: nowrap;
	}

	input {
		flex: 1;
		min-width: 0;
		height: 36px;
		padding: 0 10px;
		border-radius: 7px;
		font-size: 16px;
		box-shadow: inset 0 0 0 1px #b8c5da;
	}
</style>
