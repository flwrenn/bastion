<script lang="ts">
	import { installedWallets } from '$lib/installedWallets.svelte';
	import { wallet } from '$lib/wallet.svelte';
	import { primary, secondary } from './controls';
	import Status from './Status.svelte';
	import WalletIcon from './WalletIcon.svelte';
</script>

{#if !wallet.connected}
	<ul class="flex flex-wrap gap-2.5" aria-label="Choose a wallet">
		{#each installedWallets.list as option (option.id)}
			<li class="w-full sm:w-auto">
				<button
					type="button"
					class="{secondary} w-full justify-start sm:justify-center"
					onclick={() => wallet.connect(option)}
				>
					<WalletIcon wallet={option} class="size-6" />
					{option.name}
				</button>
			</li>
		{/each}
	</ul>
{:else if wallet.selected}
	{@const current = wallet.selected}
	<div class="flex flex-wrap items-center gap-2.5">
		{#if !wallet.correctChain}
			<button type="button" class={primary} onclick={() => wallet.connect(current)}>
				Switch to Sepolia
			</button>
		{/if}
		<button type="button" class={secondary} onclick={() => wallet.changeAccount()}>
			Change account
		</button>
		<button type="button" class={secondary} onclick={() => wallet.disconnect()}>Disconnect</button>
	</div>
{/if}
<div aria-live="polite">
	{#if wallet.pending}
		<p class="mt-3 text-[15px]">
			<Status tone="busy">Approve the request in {wallet.pending.name}.</Status>
		</p>
	{:else if wallet.error}
		<p class="mt-3 text-[15px] wrap-anywhere"><Status tone="bad">{wallet.error}</Status></p>
	{/if}
</div>
