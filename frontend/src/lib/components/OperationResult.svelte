<script lang="ts">
	import { etherscanTx, truncateHex } from '$lib/explorer';
	import ExternalLink from './ExternalLink.svelte';
	import Status from './Status.svelte';

	interface Props {
		/** What the visitor waits for while the operation is in flight, or null when none is. */
		waiting: string | null;
		error: string | null;
		userOpHash?: `0x${string}` | null;
		txHash?: `0x${string}` | null;
	}

	let { waiting, error, userOpHash = null, txHash = null }: Props = $props();
</script>

{#snippet links(tone: string)}
	{#if userOpHash || txHash}
		<p class="mt-1.5 flex flex-wrap gap-x-5 gap-y-1 text-sm {tone}">
			{#if userOpHash}
				<span>
					UserOp:
					<ExternalLink
						href="https://jiffyscan.xyz/userOpHash/{userOpHash}?network=sepolia"
						title={userOpHash}
						class="font-mono underline underline-offset-[3px] hover:decoration-2"
					>
						{truncateHex(userOpHash)}
					</ExternalLink>
				</span>
			{/if}
			{#if txHash}
				<span>
					Tx:
					<ExternalLink
						href={etherscanTx(txHash)}
						title={txHash}
						class="font-mono underline underline-offset-[3px] hover:decoration-2"
					>
						{truncateHex(txHash)}
					</ExternalLink>
				</span>
			{/if}
		</p>
	{/if}
{/snippet}

<div aria-live="polite" class="mt-4 empty:mt-0">
	{#if waiting}
		<!-- Cobalt marks a message on its way, as it does in the playground. -->
		<div class="flight relative overflow-hidden rounded-xl bg-cobalt px-4 py-3.5 text-white">
			<p class="font-semibold">Operation in flight</p>
			<p class="mt-0.5 text-[15px] text-cobalt-wash">{waiting}</p>
			{@render links('text-cobalt-wash')}
		</div>
	{:else if error}
		<div class="rounded-xl bg-bad-wash px-4 py-3.5">
			<p class="wrap-anywhere"><Status tone="bad">{error}</Status></p>
			{@render links('text-soft')}
		</div>
	{:else if userOpHash || txHash}
		<div class="rounded-xl bg-ok-wash px-4 py-3.5">
			<Status tone="ok">Included on Sepolia</Status>
			{@render links('text-soft')}
		</div>
	{/if}
</div>

<style>
	.flight::after {
		content: '';
		position: absolute;
		inset: auto 0 0;
		height: 3px;
		background: var(--color-cobalt-wash);
		transform-origin: left;
		opacity: 0.55;
	}

	@media (prefers-reduced-motion: no-preference) {
		.flight::after {
			width: 34%;
			animation: travel 1.9s cubic-bezier(0.45, 0, 0.55, 1) infinite;
		}
	}

	@keyframes travel {
		from {
			transform: translateX(-100%);
		}
		to {
			transform: translateX(300%);
		}
	}
</style>
