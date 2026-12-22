<script lang="ts">
	import { onMount } from 'svelte';
	import Inspector from '$lib/playground/Inspector.svelte';
	import Journey from '$lib/playground/Journey.svelte';
	import { Playground } from '$lib/playground/playground.svelte';

	let { data } = $props();

	// The prerendered run never changes while the page is open.
	// svelte-ignore state_referenced_locally
	const playground = new Playground(data.first);

	onMount(() => {
		playground.start();
		return () => playground.destroy();
	});
</script>

<Inspector {playground} />
<Journey {playground} />
