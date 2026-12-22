<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';

	let { children } = $props();

	const pages = [
		{ route: '/sepolia', label: 'Account' },
		{ route: '/sepolia/session', label: 'Session key' },
		{ route: '/sepolia/indexer', label: 'Indexer' }
	] as const;
</script>

<nav
	aria-label="On Sepolia"
	class="flex gap-6 border-b border-line text-[15px] font-semibold sm:gap-8"
>
	{#each pages as { route, label } (route)}
		<a
			href={resolve(route)}
			aria-current={page.route.id === route ? 'page' : undefined}
			class="-mb-px border-b-[3px] border-transparent py-2.5 text-mute hover:text-ink aria-[current]:border-ink aria-[current]:text-ink"
		>
			{label}
		</a>
	{/each}
</nav>
{@render children()}
