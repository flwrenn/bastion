<script lang="ts">
	import { encodeFunctionData, formatUnits } from 'viem';
	import { publicClient, wallet } from '$lib/wallet.svelte';
	import { FaucetTokenAbi } from '$lib/contracts/FaucetToken';
	import { faucetTokenAddress } from '$lib/config';
	import { sendUserOp } from '$lib/userOp';
	import { secondary } from './controls';
	import OperationResult from './OperationResult.svelte';
	import SendButton from './SendButton.svelte';

	let { accountAddress, canSend }: { accountAddress: `0x${string}`; canSend: boolean } = $props();

	let balance = $state<bigint | null>(null);
	let decimals = $state<number>(18);
	let symbol = $state<string>('BFT');
	let loading = $state(false);
	let claiming = $state(false);
	let error = $state<string | null>(null);
	let lastUserOpHash = $state<`0x${string}` | null>(null);
	let lastTxHash = $state<`0x${string}` | null>(null);

	async function loadBalance() {
		loading = true;
		error = null;
		try {
			const tokenAddr = faucetTokenAddress();

			const [bal, dec, sym] = await Promise.all([
				publicClient.readContract({
					address: tokenAddr,
					abi: FaucetTokenAbi,
					functionName: 'balanceOf',
					args: [accountAddress]
				}),
				publicClient.readContract({
					address: tokenAddr,
					abi: FaucetTokenAbi,
					functionName: 'decimals'
				}),
				publicClient.readContract({
					address: tokenAddr,
					abi: FaucetTokenAbi,
					functionName: 'symbol'
				})
			]);

			balance = bal;
			decimals = dec;
			symbol = sym;
		} catch (e: unknown) {
			const err = e as { shortMessage?: string; message?: string };
			error = err.shortMessage ?? err.message ?? 'Failed to read token balance';
		} finally {
			loading = false;
		}
	}

	async function claim() {
		const walletClient = wallet.client;
		if (!walletClient) {
			error = 'Wallet not connected';
			return;
		}

		claiming = true;
		error = null;
		lastUserOpHash = null;
		lastTxHash = null;

		try {
			const result = await sendUserOp(walletClient, accountAddress, [
				{
					to: faucetTokenAddress(),
					data: encodeFunctionData({
						abi: FaucetTokenAbi,
						functionName: 'claim'
					})
				}
			]);

			lastUserOpHash = result.userOpHash;
			lastTxHash = result.txHash;

			if (!result.success) {
				error = 'UserOperation reverted on-chain';
				return;
			}

			await loadBalance();
		} catch (e: unknown) {
			const err = e as { shortMessage?: string; message?: string };
			error = err.shortMessage ?? err.message ?? 'Claim failed';
		} finally {
			claiming = false;
		}
	}

	/** Format a token balance string-based to avoid Number precision loss. */
	function formatBalance(raw: bigint, dec: number): string {
		const str = formatUnits(raw, dec);
		const dot = str.indexOf('.');
		if (dot === -1) return str;
		// Keep up to 2 decimal places, strip trailing zeros.
		const trimmed = str.slice(0, dot + 3).replace(/\.?0+$/, '');
		return trimmed || '0';
	}

	$effect(() => {
		// Reload when accountAddress changes (void read registers the dependency).
		void accountAddress;
		loadBalance();
	});
</script>

<section class="p-5 sm:p-8">
	<h3 class="text-xl">Faucet Token</h3>
	<p class="mt-1 text-soft">
		A test token. An account can claim 100 every hour. Claiming again sooner fails.
	</p>

	<dl class="mt-5">
		<dt class="text-sm text-mute">Balance</dt>
		<dd class="text-4xl leading-tight font-bold tracking-[-0.03em]">
			{#if balance !== null}
				{formatBalance(balance, decimals)}
				<span class="text-lg font-semibold tracking-normal text-mute">{symbol}</span>
			{:else if loading}
				<span class="text-lg font-medium tracking-normal text-mute">Loading…</span>
			{:else}
				<span class="text-mute">—</span>
			{/if}
		</dd>
	</dl>

	<div class="mt-5">
		<SendButton {canSend} sending={claiming} onclick={claim}>Claim Tokens</SendButton>
		{#if balance === null && error && !loading}
			<button type="button" class="{secondary} mt-2 w-full sm:mt-0 sm:w-auto" onclick={loadBalance}>
				Read the balance again
			</button>
		{/if}
	</div>
	<OperationResult
		waiting={claiming
			? 'Sign the request in your wallet. Then a Sepolia block has to include it.'
			: null}
		{error}
		userOpHash={lastUserOpHash}
		txHash={lastTxHash}
	/>
</section>
