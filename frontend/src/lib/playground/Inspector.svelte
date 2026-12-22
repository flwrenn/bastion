<script lang="ts">
	import type { Playground } from './playground.svelte';

	let { playground }: { playground: Playground } = $props();
</script>

<h1>This key can only add one.</h1>
<p>{playground.verdict.reason}</p>
