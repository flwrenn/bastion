<script lang="ts">
	import { onDestroy } from 'svelte';
	import { encodeFunctionData, isAddress, toFunctionSelector } from 'viem';
	import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
	import { wallet } from '$lib/wallet.svelte';
	import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
	import { counterAddress, faucetTokenAddress } from '$lib/config';
	import { sendRawUserOp } from '$lib/userOp';
	import { truncateHex } from '$lib/explorer';
	import { resolve } from '$app/paths';
	import { danger, input, secondary, textLink } from './controls';
	import CopyButton from './CopyButton.svelte';
	import OperationResult from './OperationResult.svelte';
	import SendButton from './SendButton.svelte';
	import Status from './Status.svelte';
	import { formatWindow, timeLeft } from './time';

	let { accountAddress, canSend }: { accountAddress: `0x${string}`; canSend: boolean } = $props();

	// ── Targets & selectors ─────────────────────────────────────────────

	const TARGETS = [
		{
			id: 'counter',
			label: 'Counter',
			address: () => counterAddress(),
			functions: [{ label: 'increment()', selector: toFunctionSelector('function increment()') }]
		},
		{
			id: 'faucet',
			label: 'FaucetToken',
			address: () => faucetTokenAddress(),
			functions: [
				{ label: 'claim()', selector: toFunctionSelector('function claim()') },
				{
					label: 'transfer(address,uint256)',
					selector: toFunctionSelector('function transfer(address,uint256)')
				}
			]
		}
	];

	// ── Registration form state ─────────────────────────────────────────

	let keyAddress = $state('');
	let generatedPrivateKey = $state<string | null>(null);
	/** The address that was generated — used to detect manual edits. */
	let generatedAddress = $state<string | null>(null);
	let selectedTargetId = $state(TARGETS[0].id);
	let selectedFnIndex = $state(0);
	let validMinutes = $state(60);
	let registering = $state(false);
	let registerError = $state<string | null>(null);

	// ── Registered keys ─────────────────────────────────────────────────
	// NOTE: Keys are tracked in-memory only (the contract's sessionKeys mapping
	// is not enumerable). Refreshing the page will clear this list.

	type SessionKeyEntry = {
		address: `0x${string}`;
		privateKey: string | null;
		targetName: string;
		functionName: string;
		validAfter: number;
		validUntil: number;
		revoked: boolean;
		revoking: boolean;
	};

	let keys = $state<SessionKeyEntry[]>([]);
	let revokeError = $state<string | null>(null);

	// ── Derived ─────────────────────────────────────────────────────────

	const selectedTarget = $derived(TARGETS.find((t) => t.id === selectedTargetId) ?? TARGETS[0]);
	const selectedFn = $derived(
		selectedTarget.functions[selectedFnIndex] ?? selectedTarget.functions[0]
	);

	// Reset function index when target changes (void read registers the dependency).
	$effect(() => {
		void selectedTargetId;
		selectedFnIndex = 0;
	});

	// Clear generated private key if the user manually edits the address.
	$effect(() => {
		if (generatedAddress && keyAddress !== generatedAddress) {
			generatedPrivateKey = null;
			generatedAddress = null;
		}
	});

	// ── Actions ─────────────────────────────────────────────────────────

	function generateKey() {
		const pk = generatePrivateKey();
		const account = privateKeyToAccount(pk);
		keyAddress = account.address;
		generatedAddress = account.address;
		generatedPrivateKey = pk;
	}

	async function register() {
		const walletClient = wallet.client;
		if (!walletClient) {
			registerError = 'Wallet not connected';
			return;
		}
		if (!isAddress(keyAddress)) {
			registerError = 'Enter a valid Ethereum address or generate a key';
			return;
		}
		if (!Number.isFinite(validMinutes) || validMinutes < 1) {
			registerError = 'Duration must be at least 1 minute';
			return;
		}

		registering = true;
		registerError = null;

		const now = Math.floor(Date.now() / 1000);
		const validAfter = now;
		const validUntil = now + Math.floor(validMinutes) * 60;

		try {
			const callData = encodeFunctionData({
				abi: SmartAccountAbi,
				functionName: 'registerSessionKey',
				args: [
					keyAddress as `0x${string}`,
					selectedTarget.address(),
					selectedFn.selector as `0x${string}`,
					validAfter,
					validUntil
				]
			});

			const result = await sendRawUserOp(walletClient, accountAddress, callData);

			if (!result.success) {
				registerError = 'UserOperation reverted on-chain';
				return;
			}

			keys = [
				...keys,
				{
					address: keyAddress as `0x${string}`,
					privateKey: generatedPrivateKey,
					targetName: selectedTarget.label,
					functionName: selectedFn.label,
					validAfter,
					validUntil,
					revoked: false,
					revoking: false
				}
			];

			// Reset form.
			keyAddress = '';
			generatedPrivateKey = null;
			generatedAddress = null;
		} catch (e: unknown) {
			const err = e as { shortMessage?: string; message?: string };
			registerError = err.shortMessage ?? err.message ?? 'Registration failed';
		} finally {
			registering = false;
		}
	}

	async function revoke(index: number) {
		const walletClient = wallet.client;
		if (!walletClient) return;

		const entry = keys[index];
		if (!entry || entry.revoked) return;

		keys[index].revoking = true;
		revokeError = null;

		try {
			const callData = encodeFunctionData({
				abi: SmartAccountAbi,
				functionName: 'revokeSessionKey',
				args: [entry.address]
			});

			const result = await sendRawUserOp(walletClient, accountAddress, callData);

			if (!result.success) {
				revokeError = `Failed to revoke ${truncateHex(entry.address)}`;
				keys[index].revoking = false;
				return;
			}

			keys[index].revoked = true;
			keys[index].revoking = false;
		} catch (e: unknown) {
			const err = e as { shortMessage?: string; message?: string };
			revokeError = err.shortMessage ?? err.message ?? 'Revoke failed';
			keys[index].revoking = false;
		}
	}

	/** Ticks so that a key stops reading as active when its time runs out. */
	let now = $state(Date.now() / 1000);
	const clock = setInterval(() => (now = Date.now() / 1000), 1000);
	onDestroy(() => clearInterval(clock));
</script>

{#snippet chevron()}
	<svg
		viewBox="0 0 20 20"
		class="pointer-events-none absolute top-1/2 right-3 size-4.5 -translate-y-1/2 text-mute"
		fill="none"
		stroke="currentColor"
		stroke-width="1.9"
		stroke-linecap="round"
		stroke-linejoin="round"
		aria-hidden="true"
	>
		<path d="m5 7.5 5 5 5-5" />
	</svg>
{/snippet}

<div class="grid lg:grid-cols-2">
	<section class="p-5 sm:p-8">
		<h3 class="text-xl">Register Session Key</h3>
		<p class="mt-1 text-soft">
			The key can call one function on one contract. It can’t send ETH, and it expires by itself.
		</p>

		<div class="mt-5 space-y-5">
			<div>
				<label for="sk-address" class="mb-1.5 block text-[15px] font-semibold">Key Address</label>
				<div class="flex gap-2">
					<input
						id="sk-address"
						type="text"
						bind:value={keyAddress}
						placeholder="0x…"
						autocomplete="off"
						spellcheck="false"
						class="{input} min-w-0 flex-1 font-mono"
					/>
					<button type="button" onclick={generateKey} class={secondary}>Generate</button>
				</div>
				{#if generatedPrivateKey}
					<div class="mt-2.5 rounded-xl bg-warn-wash px-4 py-3">
						<div class="flex items-center justify-between gap-3">
							<p class="text-sm font-semibold text-warn">
								Private key (save for session key demo):
							</p>
							<CopyButton text={generatedPrivateKey} class="-mr-1.5" />
						</div>
						<code class="block text-sm leading-relaxed break-all">{generatedPrivateKey}</code>
					</div>
				{/if}
			</div>

			<div class="grid gap-5 sm:grid-cols-2 sm:gap-3">
				<div>
					<label for="sk-target" class="mb-1.5 block text-[15px] font-semibold">
						Target Contract
					</label>
					<div class="relative">
						<select
							id="sk-target"
							bind:value={selectedTargetId}
							class="{input} appearance-none pr-10"
						>
							{#each TARGETS as target (target.id)}
								<option value={target.id}>{target.label}</option>
							{/each}
						</select>{@render chevron()}
					</div>
				</div>
				<div>
					<label for="sk-fn" class="mb-1.5 block text-[15px] font-semibold">
						Allowed Function
					</label>
					<div class="relative">
						<select id="sk-fn" bind:value={selectedFnIndex} class="{input} appearance-none pr-10">
							{#each selectedTarget.functions as fn, i (fn.selector)}
								<option value={i}>{fn.label}</option>
							{/each}
						</select>{@render chevron()}
					</div>
				</div>
			</div>

			<div>
				<label for="sk-duration" class="mb-1.5 block text-[15px] font-semibold">
					Valid for (minutes)
				</label>
				<input
					id="sk-duration"
					type="number"
					min="1"
					max="10080"
					bind:value={validMinutes}
					class="{input} sm:max-w-40"
				/>
			</div>

			<div>
				<SendButton {canSend} sending={registering} onclick={register}>Register Key</SendButton>
				<OperationResult
					waiting={registering
						? 'Sign the request in your wallet. Then a Sepolia block has to include it.'
						: null}
					error={registerError}
				/>
			</div>
		</div>
	</section>

	<section class="border-t border-line p-5 sm:p-8 lg:border-t-0 lg:border-l">
		<h3 class="text-xl">Registered Keys</h3>
		{#if keys.length === 0}
			<p class="mt-1 text-soft">
				None yet. A key you register shows up here, and you can revoke it at any time.
			</p>
		{:else}
			<p class="mt-1 text-soft">
				This list lives in this tab only. Reloading, leaving the page or changing account clears it,
				private keys included.
			</p>

			<ul class="mt-3 divide-y divide-line">
				{#each keys as entry, i (i)}
					<li class="py-4">
						<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
							<p class="font-mono" title={entry.address}>{truncateHex(entry.address)}</p>
							{#if entry.revoked}
								<Status tone="idle">Revoked</Status>
							{:else if now > entry.validUntil}
								<Status tone="bad">Expired</Status>
							{:else}
								<Status tone="ok">Active</Status>
							{/if}
						</div>
						<p class="mt-1 text-[15px]">
							Can call <code class="text-[0.93em]">{entry.functionName}</code> on {entry.targetName}
						</p>
						<p class="text-[15px] text-soft">
							{formatWindow(
								entry.validAfter,
								entry.validUntil
							)}{#if !entry.revoked && now <= entry.validUntil},
								{timeLeft(entry.validUntil - now)} left{/if}
						</p>
						{#if !entry.revoked}
							<div class="mt-2.5 flex flex-wrap items-center gap-2">
								<button
									type="button"
									onclick={() => revoke(i)}
									disabled={entry.revoking}
									class={danger}
								>
									{entry.revoking ? 'Revoking…' : 'Revoke'}
								</button>
								{#if entry.privateKey}
									<CopyButton
										text={entry.privateKey}
										label="Copy private key"
										class="min-h-11 px-3.5 text-[15px]"
									/>
								{/if}
							</div>
						{/if}
					</li>
				{/each}
			</ul>

			<OperationResult
				waiting={keys.some((k) => k.revoking)
					? 'Sign the request in your wallet. The key still works until a Sepolia block includes it.'
					: null}
				error={revokeError}
			/>
			{#if keys.some((k) => k.privateKey && !k.revoked)}
				<p class="mt-3 text-[15px] text-soft">
					To use a key, copy it and open the
					<!-- A new tab, because leaving this page clears the list. -->
					<a href={resolve('/sepolia/session')} target="_blank" class={textLink}>
						Session key page in a new tab</a
					>.
				</p>
			{/if}
		{/if}
	</section>
</div>
