<script lang="ts">
	import type { IndexerStats } from '$lib/indexer.svelte';

	interface Props {
		stats: IndexerStats | null;
	}

	let { stats }: Props = $props();

	function pct(rate: number): string {
		return (rate * 100).toFixed(1) + '%';
	}

	/** A share of nothing is unknown, not 0%. */
	const shares = $derived(stats?.totalOps ? stats : null);

	const figures = $derived([
		{ label: 'Total UserOps', value: stats?.totalOps.toLocaleString() },
		{
			label: 'Success Rate',
			value: shares && pct(shares.successRate),
			note:
				shares && `${shares.successCount.toLocaleString()} of ${shares.totalOps.toLocaleString()}`
		},
		{
			label: 'Sponsored',
			value: shares && pct(shares.sponsoredRate),
			note: shares && `${shares.sponsoredCount.toLocaleString()} paymaster-funded`
		},
		{ label: 'Accounts Deployed', value: stats?.accountsDeployedCount.toLocaleString() },
		{ label: 'Unique Senders', value: stats?.uniqueSenders.toLocaleString() }
	]);
</script>

<dl class="divide-y divide-line px-5 py-1.5 md:flex md:divide-x md:divide-y-0 md:px-0 md:py-5">
	{#each figures as { label, value, note } (label)}
		<div
			class="flex items-baseline justify-between gap-4 py-2 md:block md:flex-1 md:px-3.5 md:py-0 md:first:pl-5 xl:px-5 xl:first:pl-8"
		>
			<dt class="text-[15px] text-soft md:text-sm">{label}</dt>
			<dd class="flex items-baseline gap-2.5 md:mt-0.5 md:block">
				<span
					class="order-last text-lg font-bold tracking-[-0.03em] md:text-[26px] md:leading-tight"
				>
					{value ?? '—'}
				</span>
				{#if note}
					<span class="text-sm text-mute md:block">{note}</span>
				{/if}
			</dd>
		</div>
	{/each}
</dl>
