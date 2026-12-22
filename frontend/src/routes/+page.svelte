<script lang="ts">
	import { onMount } from 'svelte';
	import Inspector from '$lib/playground/Inspector.svelte';
	import Journey from '$lib/playground/Journey.svelte';
	import { Playground } from '$lib/playground/playground.svelte';

	let { data } = $props();

	const title = 'Bastion: lend an app a key that can do one thing';
	const description =
		'An Ethereum smart account you can attack in your browser. The real contracts run in the page and name the line of Solidity that stops you.';

	// The prerendered run never changes while the page is open.
	// svelte-ignore state_referenced_locally
	const playground = new Playground(data.first);

	onMount(() => {
		playground.start();
		playground.open(location.hash);
		return () => playground.destroy();
	});
</script>

<!-- A link pasted into this tab changes the address without loading the page again. -->
<svelte:window onhashchange={() => playground.open(location.hash)} />

<svelte:head>
	<title>{title}</title>
	<meta name="description" content={description} />
	<meta property="og:type" content="website" />
	<meta property="og:title" content={title} />
	<meta property="og:description" content={description} />
	{#if data.preview}
		<meta property="og:image" content={data.preview} />
		<meta name="twitter:card" content="summary_large_image" />
	{/if}
</svelte:head>

<Inspector {playground} />
<Journey {playground} />
