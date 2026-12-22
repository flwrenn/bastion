<script lang="ts">
	import { encodeFunctionData } from 'viem';
	import { publicClient, wallet } from '$lib/wallet.svelte';
	import { CounterAbi } from '$lib/contracts/Counter';
	import { counterAddress } from '$lib/config';
	import { sendUserOp } from '$lib/userOp';
	import { secondary } from './controls';
	import OperationResult from './OperationResult.svelte';
	import SendButton from './SendButton.svelte';

	let { accountAddress, canSend }: { accountAddress: `0x${string}`; canSend: boolean } = $props();

	let count = $state<bigint | null>(null);
	let loading = $state(false);
	let sending = $state(false);
	let error = $state<string | null>(null);
	let lastUserOpHash = $state<`0x${string}` | null>(null);
	let lastTxHash = $state<`0x${string}` | null>(null);

	async function loadCount() {
		loading = true;
		error = null;
		try {
			count = await publicClient.readContract({
				address: counterAddress(),
				abi: CounterAbi,
				functionName: 'getCount',
				args: [accountAddress]
			});
		} catch (e: unknown) {
			const err = e as { shortMessage?: string; message?: string };
			error = err.shortMessage ?? err.message ?? 'Failed to read counter';
		} finally {
			loading = false;
		}
	}

	async function increment() {
		const walletClient = wallet.client;
		if (!walletClient) {
			error = 'Wallet not connected';
			return;
		}

		sending = true;
		error = null;
		lastUserOpHash = null;
		lastTxHash = null;

		try {
			const result = await sendUserOp(walletClient, accountAddress, [
				{
					to: counterAddress(),
					data: encodeFunctionData({
						abi: CounterAbi,
						functionName: 'increment'
					})
				}
			]);

			lastUserOpHash = result.userOpHash;
			lastTxHash = result.txHash;

			if (!result.success) {
				error = 'UserOperation reverted on-chain';
				return;
			}

			await loadCount();
		} catch (e: unknown) {
			const err = e as { shortMessage?: string; message?: string };
			error = err.shortMessage ?? err.message ?? 'Increment failed';
		} finally {
			sending = false;
		}
	}

	$effect(() => {
		// Reload when accountAddress changes (void read registers the dependency).
		void accountAddress;
		loadCount();
	});
</script>

<section class="p-5 sm:p-8">
	<h3 class="text-xl">Counter</h3>
	<p class="mt-1 text-soft">
		The contract keeps one number for each caller. This one belongs to your account.
	</p>

	<dl class="mt-5">
		<dt class="text-sm text-mute">Count</dt>
		<dd class="text-4xl leading-tight font-bold tracking-[-0.03em]">
			{#if count !== null}
				{count.toString()}
			{:else if loading}
				<span class="text-lg font-medium tracking-normal text-mute">Loading…</span>
			{:else}
				<span class="text-mute">—</span>
			{/if}
		</dd>
	</dl>

	<div class="mt-5">
		<SendButton {canSend} {sending} onclick={increment}>Increment</SendButton>
		{#if count === null && error && !loading}
			<button type="button" class="{secondary} mt-2 w-full sm:mt-0 sm:w-auto" onclick={loadCount}>
				Read the count again
			</button>
		{/if}
	</div>
	<OperationResult
		waiting={sending
			? 'Sign the request in your wallet. Then a Sepolia block has to include it.'
			: null}
		{error}
		userOpHash={lastUserOpHash}
		txHash={lastTxHash}
	/>
</section>
