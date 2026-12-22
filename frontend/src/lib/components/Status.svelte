<script lang="ts">
	import type { Snippet } from 'svelte';

	interface Props {
		tone: 'ok' | 'live' | 'bad' | 'warn' | 'busy' | 'idle';
		children: Snippet;
	}

	let { tone, children }: Props = $props();

	const color = $derived(
		{
			ok: 'text-ok',
			live: 'text-ok',
			bad: 'text-bad',
			warn: 'text-warn',
			busy: 'text-cobalt',
			idle: 'text-mute'
		}[tone]
	);
</script>

<span class="inline-flex items-baseline gap-1.5 font-semibold {color}">
	<svg
		viewBox="0 0 20 20"
		class="mt-[0.2em] size-[1.1em] flex-none self-start {tone === 'busy'
			? 'motion-safe:animate-spin'
			: ''}"
		fill="none"
		stroke="currentColor"
		stroke-width="1.9"
		stroke-linecap="round"
		stroke-linejoin="round"
		aria-hidden="true"
	>
		{#if tone === 'busy'}
			<path d="M10 2a8 8 0 1 1-8 8" />
		{:else}
			<circle cx="10" cy="10" r="8" stroke-dasharray={tone === 'idle' ? '3 3.28' : undefined} />
			{#if tone === 'ok'}
				<path d="m6.5 10.2 2.4 2.4 4.6-4.9" />
			{:else if tone === 'live'}
				<circle cx="10" cy="10" r="3.2" fill="currentColor" stroke="none" />
			{:else if tone === 'bad'}
				<path d="m4.6 15.4 10.8-10.8" />
			{:else if tone === 'warn'}
				<path d="M10 6v4.6M10 13.8v.1" />
			{/if}
		{/if}
	</svg>
	<span class="min-w-0">{@render children()}</span>
</span>
