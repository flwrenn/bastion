<script lang="ts">
	import type { Snippet } from 'svelte';
	import { textLink } from './controls';

	interface Props {
		href: string;
		title?: string;
		class?: string;
		children: Snippet;
	}

	let { href, title, class: className = textLink, children }: Props = $props();
</script>

<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- external URL, not app navigation -->
<a {href} {title} target="_blank" rel="noopener noreferrer" class={className}>
	{@render children()}
</a>
