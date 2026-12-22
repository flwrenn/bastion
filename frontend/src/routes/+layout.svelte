<script lang="ts">
	import './layout.css';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import favicon from '$lib/assets/favicon.svg';
	import Brand from '$lib/components/Brand.svelte';

	let { children } = $props();

	const onSepolia = $derived(page.route.id?.startsWith('/sepolia') ?? false);
	const link =
		'underline-offset-4 hover:underline aria-[current]:text-ink aria-[current]:underline';
</script>

<svelte:head><link rel="icon" href={favicon} /></svelte:head>

<div class="mx-auto max-w-[1450px] px-4 pb-16 sm:px-6 lg:px-14">
	<header class="flex flex-wrap items-center justify-between gap-x-8 gap-y-3 py-5 lg:py-7">
		<a href={resolve('/')} class="flex items-center gap-2.5 rounded-sm"><Brand /></a>
		<nav class="flex items-center gap-5 text-[15px] font-semibold text-mute sm:gap-7">
			<a href={resolve('/')} class={link} aria-current={onSepolia ? undefined : 'page'}>
				Playground
			</a>
			<a href={resolve('/sepolia')} class={link} aria-current={onSepolia ? 'page' : undefined}>
				On Sepolia
			</a>
			<a href="https://github.com/flwrenn/bastion" class={link}>Source</a>
		</nav>
	</header>
	<main>
		{@render children()}
	</main>
</div>
