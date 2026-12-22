<script lang="ts">
	import { wallet } from '$lib/wallet.svelte';
	import { primary, secondary } from './controls';
	import Status from './Status.svelte';

	let asking = $state(false);

	/** `connect` also moves a connected wallet to Sepolia. */
	async function connect() {
		asking = true;
		await wallet.connect();
		asking = false;
	}
</script>

<div class="flex flex-wrap items-center gap-2.5">
	{#if !wallet.connected}
		<button type="button" class="{primary} w-full sm:w-auto" onclick={connect}>
			Connect Wallet
		</button>
	{:else}
		{#if !wallet.correctChain}
			<button type="button" class={primary} onclick={connect}>Switch to Sepolia</button>
		{/if}
		<button type="button" class={secondary} onclick={() => wallet.disconnect()}>Disconnect</button>
	{/if}
</div>
<div aria-live="polite">
	{#if asking}
		<p class="mt-3 text-[15px]"><Status tone="busy">Approve the request in your wallet.</Status></p>
	{:else if wallet.error}
		<p class="mt-3 text-[15px] wrap-anywhere"><Status tone="bad">{wallet.error}</Status></p>
	{/if}
</div>
