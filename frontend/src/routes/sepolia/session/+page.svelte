<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { isAddress, isAddressEqual, type Hex } from 'viem';
	import { type LocalAccount, privateKeyToAccount } from 'viem/accounts';
	import { publicClient } from '$lib/wallet.svelte';
	import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
	import { sendSessionKeyUserOp } from '$lib/userOp';
	import { counterAddress, faucetTokenAddress } from '$lib/config';
	import { etherscanAddress, truncateHex } from '$lib/explorer';
	import ExternalLink from '$lib/components/ExternalLink.svelte';
	import OperationResult from '$lib/components/OperationResult.svelte';
	import SendButton from '$lib/components/SendButton.svelte';
	import Status from '$lib/components/Status.svelte';
	import { input, primary, surface, textLink } from '$lib/components/controls';
	import { formatTime, timeLeft } from '$lib/components/time';
	import { resolve } from '$app/paths';
	import Intro from '../Intro.svelte';
	import MissingSetup from '../MissingSetup.svelte';
	import { canSend as hasPimlicoKey } from '../setup';

	const canSend = hasPimlicoKey();

	// ── Known selectors ─────────────────────────────────────────────────

	/** Selectors that take no arguments — safe to execute with just the 4-byte selector. */
	const NO_ARG_SELECTORS = new Set(['0xd09de08a', '0x4e71d92d']);

	const SELECTOR_LABELS: Record<string, string> = {
		'0xd09de08a': 'increment()',
		'0x4e71d92d': 'claim()',
		'0xa9059cbb': 'transfer(address,uint256)'
	};

	// ── Form state ──────────────────────────────────────────────────────

	let accountAddress = $state('');
	let privateKeyInput = $state('');

	// ── Session key data (loaded from contract) ─────────────────────────

	type SessionKeyInfo = {
		address: `0x${string}`;
		/** The account that registered it. The form may since have been edited. */
		smartAccount: `0x${string}`;
		allowedTarget: `0x${string}`;
		/** Name of the demo contract at `allowedTarget`, if it is one. */
		targetName: string;
		allowedSelector: `0x${string}`;
		validAfter: number;
		validUntil: number;
	};

	let keyInfo = $state<SessionKeyInfo | null>(null);
	let ownerAddress = $state<`0x${string}` | null>(null);
	/** LocalAccount derived at load time — reused for signing to prevent mismatch. */
	let loadedAccount = $state<LocalAccount | null>(null);
	let loading = $state(false);
	let loadError = $state<string | null>(null);

	// ── Execution state ─────────────────────────────────────────────────

	let sending = $state(false);
	let sendError = $state<string | null>(null);
	let lastUserOpHash = $state<`0x${string}` | null>(null);
	let lastTxHash = $state<`0x${string}` | null>(null);

	// ── Live clock for expiry tracking ──────────────────────────────────

	let now = $state(Date.now() / 1000);
	let timer: ReturnType<typeof setInterval> | undefined;
	onMount(() => {
		timer = setInterval(() => (now = Date.now() / 1000), 1000);
	});
	onDestroy(() => clearInterval(timer));

	// ── Derived ─────────────────────────────────────────────────────────

	const isActive = $derived(
		keyInfo !== null &&
			keyInfo.validUntil > 0 &&
			now >= keyInfo.validAfter &&
			now < keyInfo.validUntil
	);

	const isPending = $derived(
		keyInfo !== null && keyInfo.validUntil > 0 && now < keyInfo.validAfter
	);

	const selectorLabel = $derived(
		keyInfo ? (SELECTOR_LABELS[keyInfo.allowedSelector] ?? keyInfo.allowedSelector) : ''
	);

	/** Whether the allowed function can be executed (no-arg selectors only). */
	const canExecute = $derived(keyInfo !== null && NO_ARG_SELECTORS.has(keyInfo.allowedSelector));

	function nameOf(target: string): string {
		if (isAddressEqual(target as Hex, counterAddress())) return 'Counter';
		if (isAddressEqual(target as Hex, faucetTokenAddress())) return 'FaucetToken';
		return 'Another contract';
	}

	// ── Load session key from contract ──────────────────────────────────

	async function loadKey() {
		const smartAccount = accountAddress;
		if (!isAddress(smartAccount)) {
			loadError = 'Enter a valid SmartAccount address';
			return;
		}
		if (!privateKeyInput.startsWith('0x') || privateKeyInput.length !== 66) {
			loadError = 'Enter a valid private key (0x + 64 hex chars)';
			return;
		}

		loading = true;
		loadError = null;
		keyInfo = null;
		ownerAddress = null;
		loadedAccount = null;
		lastUserOpHash = null;
		lastTxHash = null;
		sendError = null;

		try {
			const account = privateKeyToAccount(privateKeyInput as `0x${string}`);

			const [skData, owner] = await Promise.all([
				publicClient.readContract({
					address: smartAccount,
					abi: SmartAccountAbi,
					functionName: 'sessionKeys',
					args: [account.address]
				}),
				publicClient.readContract({
					address: smartAccount,
					abi: SmartAccountAbi,
					functionName: 'owner'
				})
			]);

			const [allowedTarget, allowedSelector, validAfter, validUntil] = skData;

			if (validUntil === 0) {
				loadError = 'No session key registered for this address on the SmartAccount';
				return;
			}

			ownerAddress = owner;
			loadedAccount = account;
			keyInfo = {
				address: account.address,
				smartAccount,
				allowedTarget,
				targetName: nameOf(allowedTarget),
				allowedSelector,
				validAfter,
				validUntil
			};
		} catch (e: unknown) {
			const err = e as { shortMessage?: string; message?: string };
			loadError = err.shortMessage ?? err.message ?? 'Failed to load session key';
		} finally {
			loading = false;
		}
	}

	// ── Execute allowed action ──────────────────────────────────────────

	async function execute() {
		if (!keyInfo || !ownerAddress || !loadedAccount || !canExecute) return;

		sending = true;
		sendError = null;
		lastUserOpHash = null;
		lastTxHash = null;

		try {
			const result = await sendSessionKeyUserOp(loadedAccount, ownerAddress, keyInfo.smartAccount, {
				to: keyInfo.allowedTarget,
				value: 0n,
				data: keyInfo.allowedSelector as Hex
			});

			lastUserOpHash = result.userOpHash;
			lastTxHash = result.txHash;

			if (!result.success) {
				sendError = 'UserOperation reverted on-chain';
			}
		} catch (e: unknown) {
			const err = e as { shortMessage?: string; message?: string };
			sendError = err.shortMessage ?? err.message ?? 'Execution failed';
		} finally {
			sending = false;
		}
	}
</script>

<svelte:head><title>Session key | Bastion</title></svelte:head>

{#snippet bracket()}
	<svg
		class="mt-1.5 block h-3 w-full text-[#b6ccff]"
		viewBox="0 0 160 12"
		preserveAspectRatio="none"
		aria-hidden="true"
	>
		<path
			d="M1 1V5H75L80 10L85 5H159V1"
			fill="none"
			stroke="currentColor"
			stroke-width="1.35"
			vector-effect="non-scaling-stroke"
		/>
	</svg>
{/snippet}

<Intro title="Act with a session key">
	With an account’s address and a session key’s private key, but no wallet, send an operation that
	the key signs in place of the owner.
</Intro>

{#if !canSend}
	<div class="mb-5">
		<MissingSetup title="This site can’t send operations">
			<p>
				It was built without a Pimlico key (<code class="text-[0.9em]">PUBLIC_PIMLICO_API_KEY</code
				>), and Pimlico is what sends each operation and pays its gas. You can still load a key and
				read what its account lets it do. In the playground you can use a session key, and attack
				one, right away.
			</p>
		</MissingSetup>
	</div>
{/if}

<div class="{surface} grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.73fr)]">
	<section class="p-5 sm:p-8">
		<h2 class="text-[21px] leading-tight">Connect Session Key</h2>

		<div class="mt-5 space-y-5">
			<div>
				<label for="sa-address" class="mb-1.5 block text-[15px] font-semibold">
					SmartAccount Address
				</label>
				<input
					id="sa-address"
					type="text"
					bind:value={accountAddress}
					placeholder="0x…"
					autocomplete="off"
					spellcheck="false"
					class="{input} font-mono"
				/>
			</div>

			<div>
				<label for="sk-pk" class="mb-1.5 block text-[15px] font-semibold">
					Session Key Private Key
				</label>
				<input
					id="sk-pk"
					type="password"
					bind:value={privateKeyInput}
					placeholder="0x…"
					autocomplete="off"
					aria-describedby="sk-pk-note"
					class="{input} font-mono"
				/>
				<p id="sk-pk-note" class="mt-1.5 text-sm text-mute">
					It stays in this tab, which signs with it. Only paste keys made for this demo.
				</p>
			</div>

			<button
				type="button"
				onclick={loadKey}
				disabled={loading}
				class="{primary} w-full sm:w-auto sm:min-w-44"
			>
				{loading ? 'Loading…' : 'Load Session Key'}
			</button>
			<OperationResult waiting={null} error={loadError} />
		</div>
	</section>

	{#if keyInfo}
		<div class="flex min-w-0 flex-col">
			<!-- The one call this key may make, set out the way the playground sets out a message. -->
			<section
				class="permission bg-cobalt px-5 py-5 text-white sm:px-8 sm:py-7 lg:rounded-tr-[18px]"
			>
				<div class="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
					<h2 class="text-[21px] leading-tight">Session Key Permissions</h2>
					<p class="text-sm text-cobalt-wash">
						Key Address
						<span class="ml-1 font-mono" title={keyInfo.address}
							>{truncateHex(keyInfo.address)}</span
						>
					</p>
				</div>

				<dl
					class="mt-4 grid grid-cols-[1fr_1fr_0.45fr] gap-x-[4cqw] border-t border-white/30 pt-5 text-center"
				>
					<div>
						<dt class="text-left text-sm font-semibold sm:text-[15px]">Allowed Target</dt>
						<dd>
							<ExternalLink
								href={etherscanAddress(keyInfo.allowedTarget)}
								title={keyInfo.allowedTarget}
								class="glyphs block font-mono hover:underline hover:decoration-1 hover:underline-offset-4"
							>
								{truncateHex(keyInfo.allowedTarget)}
							</ExternalLink>
							{@render bracket()}
							<span class="meaning">{keyInfo.targetName}</span>
						</dd>
					</div>
					<div>
						<dt class="text-left text-sm font-semibold sm:text-[15px]">Allowed Function</dt>
						<dd>
							<span class="glyphs block font-mono">{keyInfo.allowedSelector}</span>
							{@render bracket()}
							<span class="meaning wrap-anywhere">
								{selectorLabel === keyInfo.allowedSelector ? 'Unknown function' : selectorLabel}
							</span>
						</dd>
					</div>
					<div>
						<dt class="text-left text-sm font-semibold sm:text-[15px]">Value</dt>
						<dd>
							<span class="glyphs block font-mono">0</span>
							{@render bracket()}
							<span class="meaning">No ETH</span>
						</dd>
					</div>
				</dl>

				<dl class="mt-6 flex flex-wrap gap-x-10 gap-y-3 border-t border-white/30 pt-4">
					<div>
						<dt class="text-sm text-cobalt-wash">Valid From</dt>
						<dd class="font-semibold">{formatTime(keyInfo.validAfter)}</dd>
					</div>
					<div>
						<dt class="text-sm text-cobalt-wash">Valid Until</dt>
						<dd class="font-semibold">{formatTime(keyInfo.validUntil)}</dd>
					</div>
				</dl>
			</section>

			<section class="p-5 sm:px-8 sm:py-7">
				<dl class="flex flex-wrap items-baseline gap-x-3">
					<dt class="sr-only">Status</dt>
					<dd class="text-[26px] font-bold tracking-[-0.035em]">
						{#if isActive}
							<Status tone="ok">Active</Status>
						{:else if isPending}
							<Status tone="warn">Not yet active</Status>
						{:else}
							<Status tone="bad">Expired</Status>
						{/if}
					</dd>
					{#if isActive}
						<dd class="text-soft">for another {timeLeft(keyInfo.validUntil - now)}</dd>
					{:else if isPending}
						<dd class="text-soft">starts in {timeLeft(keyInfo.validAfter - now)}</dd>
					{/if}
				</dl>
				<p class="mt-1.5 mb-5 max-w-[60ch] text-pretty text-soft">
					{#if isPending || isActive}
						{#if canExecute}
							The account accepts this call from the key and refuses every other one.
						{:else}
							This page can only run <code>increment()</code> and <code>claim()</code>.
						{/if}
					{:else}
						The EntryPoint refuses operations from this key now. The owner can register a new one on
						the <a href={resolve('/sepolia')} class={textLink}>Account page</a>.
					{/if}
				</p>

				<SendButton
					{canSend}
					{sending}
					disabled={!isActive || isPending || !canExecute}
					onclick={execute}
				>
					{#if isPending}
						Not Yet Active
					{:else if !isActive}
						Key Expired
					{:else if !canExecute}
						Not Supported Here
					{:else}
						Execute {selectorLabel}
					{/if}
				</SendButton>
				<OperationResult
					waiting={sending
						? 'The session key signs the request. Then a Sepolia block has to include it.'
						: null}
					error={sendError}
					userOpHash={lastUserOpHash}
					txHash={lastTxHash}
				/>
			</section>
		</div>
	{:else}
		<section
			class="flex flex-col justify-center border-t border-line p-5 sm:p-8 lg:rounded-r-[18px] lg:border-t-0 lg:border-l lg:px-14"
		>
			{#if loading}
				<p class="text-lg"><Status tone="busy">Reading the key from the account…</Status></p>
			{:else}
				<h2 class="text-[26px] leading-tight">The key’s permission shows up here</h2>
				<p class="mt-2 max-w-[60ch] text-pretty text-soft">
					The account stores one contract, one function and a time window for each key. This page
					reads them from Sepolia.
				</p>
				<h3 class="mt-6 text-base tracking-[-0.015em]">No key yet?</h3>
				<ol
					class="mt-1.5 max-w-[60ch] list-decimal space-y-1.5 pl-5 text-soft marker:font-semibold"
				>
					<li>
						Deploy an account and register a key on the
						<a href={resolve('/sepolia')} class={textLink}>Account page</a>.
					</li>
					<li>Copy the account’s address and the key’s private key.</li>
					<li>
						Paste both here from a second tab, because leaving the Account page clears its keys.
					</li>
				</ol>
			{/if}
		</section>
	{/if}
</div>

<style>
	.permission {
		container-type: inline-size;
	}

	.permission :global(.glyphs) {
		margin-top: 0.35em;
		font-size: clamp(1rem, 4.3cqw, 2.1rem);
		line-height: 1.3;
		letter-spacing: 0.02em;
	}

	.meaning {
		display: block;
		margin-top: 0.25rem;
		font-size: clamp(0.95rem, 2.55cqw, 1.3rem);
		font-weight: 600;
		letter-spacing: -0.025em;
	}
</style>
