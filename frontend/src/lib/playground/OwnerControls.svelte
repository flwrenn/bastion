<script lang="ts">
	import { tick } from 'svelte';
	import type { KeyStatus } from './attempts';
	import type { Playground } from './playground.svelte';

	let { playground }: { playground: Playground } = $props();

	let actions: HTMLDivElement;

	/** The buttons change with the key, so focus moves to the one that took their place. */
	async function act(action: () => Promise<void>) {
		const focused = actions.contains(document.activeElement);
		await action();
		await tick();
		if (focused && document.activeElement === document.body) {
			actions.querySelector('button')?.focus({ preventScroll: true });
		}
	}

	const minutes = $derived(Math.ceil(playground.keyTimeLeft / 60));
	const status: Record<KeyStatus, string> = $derived({
		active: `The app’s key may add one to the counter for another ${minutes} minutes.`,
		revoked: 'You revoked the app’s key.',
		expired: 'The app’s key has expired.',
		replaced: 'The account has a new owner, and the app’s key went with the old one.'
	});
</script>

<section class="owner">
	<div>
		<h2>You can also play the owner</h2>
		<p role="status">{status[playground.keyStatus]}</p>
	</div>
	<div class="actions" bind:this={actions}>
		{#if playground.keyStatus === 'active'}
			<button type="button" onclick={() => act(playground.revokeKey)}>Revoke the key</button>
			<button type="button" onclick={() => act(playground.skipAhead)}>Skip past its expiry</button>
			<button type="button" onclick={() => act(playground.changeOwner)}>Change the owner</button>
		{:else}
			<button type="button" class="issue" onclick={() => act(playground.issueKey)}
				>Give the app a new key</button
			>
		{/if}
	</div>
</section>

<style>
	.owner {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 14px 32px;
		padding: 18px clamp(16px, 2.4vw, 42px);
		border-top: 1px solid var(--color-line);
	}

	h2 {
		font-size: 17px;
		letter-spacing: -0.02em;
	}

	p {
		margin-top: 2px;
		font-size: 15px;
		color: var(--color-soft);
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}

	button {
		min-height: 44px;
		padding: 0 16px;
		border-radius: 9px;
		font-size: 15px;
		font-weight: 600;
		box-shadow: inset 0 0 0 1px #b8c5da;
	}

	button:hover {
		color: var(--color-cobalt);
		background: var(--color-cobalt-wash);
		box-shadow: inset 0 0 0 1px var(--color-cobalt);
	}

	.issue {
		color: white;
		background: var(--color-cobalt);
		box-shadow: none;
	}

	.issue:hover {
		color: white;
		background: var(--color-cobalt-deep);
	}

	@media (max-width: 520px) {
		.actions,
		button {
			width: 100%;
		}
	}
</style>
