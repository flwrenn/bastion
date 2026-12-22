<script lang="ts">
	import ConnectButton from '$lib/components/ConnectButton.svelte';

	let { children } = $props();
</script>

<div class="mb-8 flex justify-end">
	<ConnectButton />
</div>
{@render children()}
