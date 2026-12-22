<script lang="ts">
	import type { Snippet } from 'svelte';
	import { resolve } from '$app/paths';
	import { primary, secondary } from '$lib/components/controls';

	let { title, children }: { title: string; children: Snippet } = $props();
</script>

<section class="rounded-[18px] bg-cobalt-wash p-5 sm:px-8 sm:py-7">
	<h2 class="text-[21px] leading-tight">{title}</h2>
	<div class="mt-2 max-w-[74ch] space-y-2 text-pretty text-soft">{@render children()}</div>
	<div class="mt-5 flex flex-wrap gap-2.5">
		<a href={resolve('/')} class="{primary} w-full sm:w-auto">Open the playground</a>
		<a href="https://github.com/flwrenn/bastion#quick-start" class="{secondary} w-full sm:w-auto">
			Run Bastion yourself
		</a>
	</div>
</section>
