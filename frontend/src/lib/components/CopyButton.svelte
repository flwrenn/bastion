<script lang="ts">
	import { onDestroy } from 'svelte';

	interface Props {
		text: string;
		label?: string;
		class?: string;
	}

	let { text, label = 'Copy', class: className = '' }: Props = $props();

	let copied = $state(false);
	let timer: ReturnType<typeof setTimeout> | undefined;
	onDestroy(() => clearTimeout(timer));

	async function copy() {
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			// Fallback: select a temporary textarea (insecure context).
			const el = document.createElement('textarea');
			el.value = text;
			el.style.position = 'fixed';
			el.style.opacity = '0';
			document.body.appendChild(el);
			el.select();
			const done = document.execCommand('copy');
			document.body.removeChild(el);
			if (!done) return;
		}
		copied = true;
		clearTimeout(timer);
		timer = setTimeout(() => (copied = false), 2000);
	}
</script>

<button
	type="button"
	onclick={copy}
	class="inline-flex min-h-9 items-center gap-1.5 rounded-[7px] px-2.5 text-sm font-semibold text-cobalt hover:bg-cobalt-wash {className}"
>
	<svg
		viewBox="0 0 20 20"
		class="size-4 flex-none"
		fill="none"
		stroke="currentColor"
		stroke-width="1.7"
		stroke-linecap="round"
		stroke-linejoin="round"
		aria-hidden="true"
	>
		{#if copied}
			<path d="m4 10.5 4 4 8-9" />
		{:else}
			<rect x="7" y="7" width="10" height="10" rx="2" />
			<path d="M13 4.5V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h.5" />
		{/if}
	</svg>
	<span aria-live="polite">{copied ? 'Copied' : label}</span>
</button>
