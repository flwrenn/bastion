<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import { installedWallets } from '$lib/installedWallets.svelte';
	import { wallet } from '$lib/wallet.svelte';
	import { account } from '$lib/account.svelte';
	import { etherscanAddress, truncateHex } from '$lib/explorer';
	import ConnectButton from '$lib/components/ConnectButton.svelte';
	import CopyButton from '$lib/components/CopyButton.svelte';
	import CounterCard from '$lib/components/CounterCard.svelte';
	import ExternalLink from '$lib/components/ExternalLink.svelte';
	import FaucetTokenCard from '$lib/components/FaucetTokenCard.svelte';
	import OperationResult from '$lib/components/OperationResult.svelte';
	import SendButton from '$lib/components/SendButton.svelte';
	import SessionKeyManager from '$lib/components/SessionKeyManager.svelte';
	import Status from '$lib/components/Status.svelte';
	import WalletIcon from '$lib/components/WalletIcon.svelte';
	import { primary, secondary, surface } from '$lib/components/controls';
	import Intro from './Intro.svelte';
	import MissingSetup from './MissingSetup.svelte';
	import { canSend as hasPimlicoKey } from './setup';

	const canSend = hasPimlicoKey();

	const steps = [
		{ title: 'Connect a wallet', text: 'It becomes the owner. It signs, and never pays gas.' },
		{
			title: 'Deploy the account',
			text: 'Its address is known before any code is there. The first operation puts the code there.'
		},
		{ title: 'Let the account act', text: 'Add one to a counter, or claim 100 test tokens.' },
		{
			title: 'Give out a session key',
			text: 'It can call one function on one contract until it expires or you revoke it.'
		}
	];

	// ── Wallet detection ────────────────────────────────────────────────

	onMount(() => installedWallets.watch());

	let panel: HTMLDivElement;
	let opened = false;

	/** A wallet button goes away once it has worked. Its keyboard focus moves to the new heading. */
	$effect(() => {
		void [wallet.connected, wallet.correctChain];
		const heading = panel.querySelector('h2');
		if (opened && heading && document.activeElement === document.body) {
			heading.tabIndex = -1;
			heading.focus({ preventScroll: true });
		}
		opened = true;
	});

	// ── Account state ───────────────────────────────────────────────────

	/** The account's code has not been read yet, so "not deployed" would be a guess. */
	let checking = $state(false);
	/** Tells a failed deployment from a failed read: both end up in `account.error`. */
	let triedDeploy = $state(false);

	/** Id of the latest read, so an earlier one that finishes late changes nothing. */
	let latestRead = 0;

	async function load(owner: `0x${string}`) {
		const id = ++latestRead;
		checking = true;
		triedDeploy = false;
		await account.load(owner);
		if (id === latestRead) checking = false;
	}

	function deploy() {
		triedDeploy = true;
		account.deploy();
	}

	$effect(() => {
		if (wallet.address && wallet.correctChain) {
			load(wallet.address);
		} else {
			account.reset();
		}
	});

	const unread = $derived(account.error !== null && !triedDeploy && !account.deployed);
	const step = $derived(account.deployed ? 2 : wallet.connected && wallet.correctChain ? 1 : 0);
</script>

<svelte:head><title>Account on Sepolia | Bastion</title></svelte:head>

{#snippet hex(address: string)}
	<!-- Two halves, so a narrow screen breaks the address in the middle. -->
	<span class="inline-block">{address.slice(0, 21)}</span><span class="inline-block"
		>{address.slice(21)}</span
	>
{/snippet}

<Intro title="Your account on Sepolia">
	With a browser wallet and no ETH, deploy a smart account that you own, and let other keys act for
	it within limits you set.
</Intro>

{#if !canSend}
	<div class="mb-5">
		<MissingSetup title="This site can’t send operations">
			<p>
				It was built without a Pimlico key (<code class="text-[0.9em]">PUBLIC_PIMLICO_API_KEY</code
				>), and Pimlico is what sends each operation and pays its gas. You can still connect a
				wallet to see the address your account would have. The playground needs neither a wallet nor
				a key.
			</p>
		</MissingSetup>
	</div>
{/if}

<div class="{surface} grid lg:grid-cols-[minmax(0,1.73fr)_minmax(0,1fr)]" bind:this={panel}>
	<div class="min-w-0">
		{#if wallet.connected}
			<section
				class="flex flex-wrap items-end justify-between gap-x-8 gap-y-4 border-b border-line p-5 sm:px-8 sm:py-6"
			>
				<div class="min-w-0">
					<h2 class="text-[21px] leading-tight">Wallet</h2>
					<dl class="mt-3 flex flex-wrap gap-x-8 gap-y-3">
						{#if wallet.selected}
							<div>
								<dt class="text-sm text-mute">Extension</dt>
								<dd class="flex items-center gap-2">
									<WalletIcon wallet={wallet.selected} class="size-5" />
									{wallet.selected.name}
								</dd>
							</div>
						{/if}
						<div>
							<dt class="text-sm text-mute">Address</dt>
							<dd class="font-mono text-[15px]">{@render hex(wallet.address!)}</dd>
						</div>
						<div>
							<dt class="text-sm text-mute">Network</dt>
							<dd>
								{#if wallet.correctChain}
									{wallet.chainName}
								{:else}
									<Status tone="warn">{wallet.chainName}</Status>
								{/if}
							</dd>
						</div>
					</dl>
				</div>
				{#if wallet.correctChain}
					<div><ConnectButton /></div>
				{/if}
			</section>
		{/if}

		{#if !wallet.connected}
			<section class="flex h-full flex-col justify-center p-5 sm:p-8 lg:px-14">
				{#if installedWallets.list.length}
					<h2 class="text-[26px] leading-tight lg:text-[34px]">Connect a wallet to start</h2>
					<p class="mt-2 mb-5 max-w-[56ch] text-pretty text-soft">
						The account you pick will own the smart account. It only signs messages, so it can be
						empty. If your wallet is on another network, it will ask you to switch to Sepolia.
					</p>
					<ConnectButton />
				{:else}
					<h2 class="text-[26px] leading-tight lg:text-[34px]">
						This browser has no Ethereum wallet
					</h2>
					<p class="mt-2 mb-5 max-w-[56ch] text-pretty text-soft">
						This page needs one to sign for your account. Install MetaMask or Rabby and reload{#if canSend},
							or use the playground, which runs the contracts in this tab without a wallet{/if}.
					</p>
					<div class="flex flex-wrap gap-2.5">
						{#if canSend}
							<a href={resolve('/')} class="{primary} w-full sm:w-auto">Open the playground</a>
						{/if}
						<ExternalLink
							href="https://metamask.io/download"
							class="{secondary} flex-1 sm:flex-none"
						>
							Get MetaMask
						</ExternalLink>
						<ExternalLink href="https://rabby.io" class="{secondary} flex-1 sm:flex-none">
							Get Rabby
						</ExternalLink>
					</div>
				{/if}
			</section>
		{:else if !wallet.correctChain}
			<section class="p-5 sm:p-8">
				<h2 class="text-[26px] leading-tight">Your wallet is on another network</h2>
				<p class="mt-2 mb-5 max-w-[56ch] text-pretty text-soft">
					Bastion’s contracts are on Sepolia, an Ethereum test network. Switch to it to see your
					account.
				</p>
				<ConnectButton />
			</section>
		{:else}
			<section class="p-5 sm:p-8">
				<h2 class="text-[21px] leading-tight">Smart Account</h2>
				<dl class="mt-3 space-y-4">
					<div>
						<dt class="flex min-h-9 items-center gap-2 text-sm text-mute">
							Account Address
							{#if account.smartAccountAddress}
								<CopyButton text={account.smartAccountAddress} label="Copy address" />
							{/if}
						</dt>
						<dd>
							{#if account.smartAccountAddress}
								<ExternalLink
									href={etherscanAddress(account.smartAccountAddress)}
									title="Open on Etherscan"
									class="font-mono text-[clamp(1.3rem,1.72vw,1.55rem)] leading-snug tracking-[-0.03em] decoration-cobalt underline-offset-[6px] hover:text-cobalt hover:underline"
								>
									{@render hex(account.smartAccountAddress)}
								</ExternalLink>
							{:else if unread}
								<span class="text-mute">Unknown</span>
							{:else}
								<span class="text-mute">Asking the factory contract…</span>
							{/if}
						</dd>
					</div>
					<div class="flex flex-wrap gap-x-10 gap-y-4">
						<div>
							<dt class="text-sm text-mute">Status</dt>
							<dd class="text-lg">
								{#if account.deploying}
									<Status tone="busy">Deploying…</Status>
								{:else if account.deployed}
									<Status tone="ok">Deployed</Status>
								{:else if unread}
									<Status tone="warn">Could not be read</Status>
								{:else if checking}
									<Status tone="busy">Checking…</Status>
								{:else}
									<Status tone="idle">Not deployed</Status>
								{/if}
							</dd>
						</div>
						{#if account.deployUserOpHash}
							<div>
								<dt class="text-sm text-mute">UserOp Hash</dt>
								<dd class="text-lg">
									<ExternalLink
										href="https://jiffyscan.xyz/userOpHash/{account.deployUserOpHash}?network=sepolia"
										title={account.deployUserOpHash}
										class="font-mono text-base text-cobalt underline underline-offset-[3px] hover:decoration-2"
									>
										{truncateHex(account.deployUserOpHash)}
									</ExternalLink>
								</dd>
							</div>
						{/if}
					</div>
				</dl>

				{#if !account.deployed && !account.deploying && !checking && !unread}
					<p class="mt-5 mb-4 max-w-[60ch] text-pretty text-soft">
						Nothing is at this address yet. It is worked out from your wallet’s address, so the
						account can only ever land here.
					</p>
					<SendButton {canSend} sending={false} onclick={deploy}>Deploy Account</SendButton>
				{/if}
				{#if account.deploying || account.error}
					<OperationResult
						waiting={!account.deploying
							? null
							: account.deployUserOpHash
								? 'Signed and sent. A Sepolia block has to include it.'
								: 'Sign the request in your wallet. It is a message, not a transaction.'}
						error={account.error}
					/>
				{/if}
				{#if unread}
					<button
						type="button"
						class="{secondary} mt-3 w-full sm:w-auto"
						onclick={() => load(wallet.address!)}
					>
						Read the account again
					</button>
				{/if}
			</section>
		{/if}
	</div>

	<ol
		class="space-y-5 border-t border-line p-5 sm:p-8 lg:block lg:border-t-0 lg:border-l {account.deployed
			? 'hidden'
			: ''}"
	>
		{#each steps as { title, text }, i (title)}
			<li class="flex gap-3.5" aria-current={i === step ? 'step' : undefined}>
				<span
					class="mt-px grid size-7 flex-none place-items-center rounded-full text-sm font-bold {i <
					step
						? 'bg-ok-wash text-ok'
						: i === step
							? 'bg-ink text-white'
							: 'text-mute inset-ring inset-ring-[#b8c5da]'}"
				>
					{#if i < step}
						<svg
							viewBox="0 0 20 20"
							class="size-4"
							fill="none"
							stroke="currentColor"
							stroke-width="2.4"
						>
							<title>Done</title>
							<path d="m4.5 10.5 3.7 3.7 7.3-8" />
						</svg>
					{:else}
						{i + 1}
					{/if}
				</span>
				<div>
					<p class="leading-7 font-semibold">{title}</p>
					<p class="text-[15px] text-pretty text-soft">{text}</p>
				</div>
			</li>
		{/each}
	</ol>
</div>

{#if wallet.correctChain && account.deployed && account.smartAccountAddress}
	<h2 class="mt-10 mb-4 text-[26px] leading-tight">Interact</h2>
	<div class="{surface} grid divide-y divide-line md:grid-cols-2 md:divide-x md:divide-y-0">
		<CounterCard accountAddress={account.smartAccountAddress} {canSend} />
		<FaucetTokenCard accountAddress={account.smartAccountAddress} {canSend} />
	</div>

	<h2 class="mt-10 mb-4 text-[26px] leading-tight">Session Keys</h2>
	<div class={surface}>
		<SessionKeyManager accountAddress={account.smartAccountAddress} {canSend} />
	</div>
{/if}
