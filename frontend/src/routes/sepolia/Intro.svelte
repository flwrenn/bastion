<script lang="ts">
	import type { Snippet } from 'svelte';

	interface Props {
		title: string;
		/** Shown on the title's line, such as the state of a connection. */
		aside?: Snippet;
		children: Snippet;
	}

	let { title, aside, children }: Props = $props();
</script>

<div class="mt-8 mb-6 sm:mt-10 sm:mb-7">
	<div class="flex flex-wrap items-baseline gap-x-6 gap-y-2">
		<h1 class="text-[clamp(1.9rem,3.5vw,3.25rem)] leading-[1.08] tracking-[-0.05em]">{title}</h1>
		{@render aside?.()}
	</div>
	<p
		class="mt-2.5 max-w-[76ch] text-[clamp(1rem,1.3vw,1.2rem)] leading-normal text-pretty text-soft"
	>
		{@render children()}
	</p>
</div>
