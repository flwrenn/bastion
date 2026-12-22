<script lang="ts">
	import { env } from '$env/dynamic/public';
	import { feed } from '$lib/indexer.svelte';
	import StatsPanel from '$lib/components/StatsPanel.svelte';
	import Status from '$lib/components/Status.svelte';
	import { surface, textLink } from '$lib/components/controls';
	import Intro from '../Intro.svelte';
	import MissingSetup from '../MissingSetup.svelte';
	import { hasIndexer } from '../setup';
	import OperationsTable from './OperationsTable.svelte';

	const configured = hasIndexer();

	$effect(() => {
		if (!configured) return;
		feed.connect();
		return () => feed.disconnect();
	});

	/**
	 * True from the moment the feed gives up until the indexer answers again. The feed goes back
	 * to `polling` for a while on every retry, so its status alone would flicker between the two.
	 */
	let lost = $state(false);
	$effect(() => {
		if (feed.status === 'disconnected') lost = true;
		else if (feed.status === 'connected') lost = false;
	});
	$effect(() => {
		// Each answered stats request stores a new object.
		if (feed.stats) lost = false;
	});

	const answered = $derived(feed.stats !== null || feed.operations.length > 0);
	const view = $derived.by(() => {
		if (!configured) return 'missing';
		if (lost) return 'unreachable';
		if (feed.status === 'connected') return 'live';
		// Until something has answered, polling is still the first attempt to connect.
		if (feed.status === 'connecting' || !answered) return 'connecting';
		return 'polling';
	});

	/** Auto-scroll: keep the page scrolled to top when new ops arrive (if user is near top). */
	let prevCount = 0;

	$effect(() => {
		const count = feed.operations.length;
		if (count > prevCount) {
			// Only auto-scroll if the user hasn't scrolled down more than 100px.
			if (window.scrollY < 100) {
				window.scrollTo({ top: 0, behavior: 'smooth' });
			}
		}
		prevCount = count;
	});
</script>

<svelte:head><title>Indexer Live Feed | Bastion</title></svelte:head>

<Intro title="Indexer Live Feed">
	{#snippet aside()}
		<p role="status" class="text-lg">
			{#if view === 'live'}
				<Status tone="live">Live</Status>
			{:else if view === 'polling'}
				<Status tone="warn">Polling (REST)</Status>
			{:else if view === 'connecting'}
				<Status tone="busy">Connecting…</Status>
			{:else if view === 'unreachable'}
				<Status tone="bad">Unreachable</Status>
			{:else}
				<Status tone="idle">No indexer</Status>
			{/if}
		</p>
	{/snippet}
	With Bastion’s Go indexer running, watch every operation that Sepolia’s shared EntryPoint runs, not
	only your own.
</Intro>

{#if view === 'missing'}
	<MissingSetup title="This site has no indexer">
		<p>
			The indexer is a Go service with its own Postgres database and Sepolia connection, so a static
			site can’t run it. This one was built without the address of one (<code class="text-[0.9em]"
				>PUBLIC_INDEXER_URL</code
			>).
		</p>
		<p>
			It records every operation the EntryPoint runs. When Sepolia replaces recent blocks, it swaps
			the old rows for the new ones in one transaction. Run Bastion yourself to see the feed, or
			read
			<a href="https://github.com/flwrenn/bastion/tree/main/indexer" class={textLink}
				>the indexer’s source</a
			>.
		</p>
	</MissingSetup>
{:else if view === 'unreachable' && feed.operations.length === 0}
	<MissingSetup title="The indexer isn’t answering">
		<p>
			Nothing answered at
			{#if env.PUBLIC_INDEXER_URL}<code class="text-[0.9em] wrap-anywhere"
					>{env.PUBLIC_INDEXER_URL}</code
				>.{:else}the local indexer’s default address.{/if}
			Start it with <code class="text-[0.9em] whitespace-nowrap">make dev</code>, or set
			<code class="text-[0.9em]">PUBLIC_INDEXER_URL</code> to one that is running. This page keeps trying.
		</p>
	</MissingSetup>
{:else}
	<div class="{surface} overflow-clip">
		<StatsPanel stats={feed.stats} />

		{#if view === 'unreachable'}
			<p class="border-t border-line bg-bad-wash px-5 py-3 text-[15px] xl:px-8">
				The indexer stopped answering. These rows are from before, and the page keeps trying to
				reconnect.
			</p>
		{:else if view === 'polling'}
			<p class="border-t border-line bg-warn-wash px-5 py-3 text-[15px] xl:px-8">
				The live connection closed. The page asks for new operations every 5 seconds while it
				reconnects.
			</p>
		{/if}

		{#if feed.operations.length > 0}
			<OperationsTable operations={feed.operations} />
		{:else}
			<div class="border-t border-line px-5 py-14 sm:py-20 xl:px-8">
				{#if view === 'connecting'}
					<p class="text-lg"><Status tone="busy">Connecting to the indexer…</Status></p>
				{:else if feed.stats?.totalOps === 0}
					<h2 class="text-[26px] leading-tight">No operations stored yet</h2>
					<p class="mt-2 max-w-[60ch] text-pretty text-soft">
						The indexer is connected and still empty. It stores an operation once its block is a few
						blocks deep, and the row appears here by itself.
					</p>
				{:else}
					<p class="text-lg text-soft">Waiting for operations…</p>
				{/if}
			</div>
		{/if}
	</div>
	{#if feed.operations.length > 0}
		<p class="mt-3 text-right text-sm text-mute">
			Showing {feed.operations.length} operation{feed.operations.length === 1 ? '' : 's'}
		</p>
	{/if}
{/if}
