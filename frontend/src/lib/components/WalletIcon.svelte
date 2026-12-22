<script lang="ts">
	import type { InstalledWallet } from '$lib/installedWallets.svelte';

	let { wallet, class: size }: { wallet: InstalledWallet; class: string } = $props();
</script>

<!-- Always an <img>: scripts inside an SVG do not run there. -->
{#if wallet.icon}
	<img src={wallet.icon} alt="" class="{size} shrink-0 rounded-[5px]" />
{:else}
	<svg
		viewBox="0 0 24 24"
		class="{size} shrink-0"
		fill="none"
		stroke="currentColor"
		aria-hidden="true"
	>
		<path
			d="M4 7.5h14a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zm0 0a2 2 0 0 1 2-2h10v2M16 13.2h.01"
			stroke-width="1.8"
			stroke-linecap="round"
			stroke-linejoin="round"
		/>
	</svg>
{/if}
