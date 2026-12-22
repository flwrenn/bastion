<script lang="ts" module>
	/** A monoline alphabet drawn for this page, so 0 and 8 or B and 8 never blur together. */
	const GLYPHS: Record<string, string> = {
		0: 'M3 1H9L11 3V15L9 17H3L1 15V3ZM6 8V10',
		1: 'M2 5L6 1H7V17M2 17H11',
		2: 'M1 5V3L3 1H9L11 3V7L1 15V17H11',
		3: 'M1 3L3 1H9L11 3V7L9 9H5M9 9L11 11V15L9 17H3L1 15',
		4: 'M9 17V1H8L1 11V12H12',
		5: 'M11 1H1V8H9L11 10V15L9 17H3L1 15',
		6: 'M11 3L9 1H3L1 3V15L3 17H9L11 15V10L9 8H3L1 10',
		7: 'M1 1H11V3L4 17',
		8: 'M3 1H9L11 3V7L9 9H3L1 7V3ZM3 9L1 11V15L3 17H9L11 15V11L9 9',
		9: 'M1 15L3 17H9L11 15V3L9 1H3L1 3V8L3 10H9L11 8',
		a: 'M1 17V6L5 1H7L11 6V17M1 11H11',
		b: 'M1 9H9L11 11V15L9 17H1V1H9L11 3V7L9 9',
		c: 'M11 5V3L9 1H3L1 3V15L3 17H9L11 15V13',
		d: 'M1 1H7L11 5V13L7 17H1Z',
		e: 'M11 1H1V17H11M1 9H9',
		f: 'M11 1H1V17M1 9H9',
		/** Stands where the second digit of a byte is still to come. */
		_: 'M2 17H10'
	};
</script>

<script lang="ts">
	let { byte, changed }: { byte: string; changed: boolean } = $props();
</script>

<span class="byte" class:changed>
	{#each byte as digit, i (i)}
		<svg viewBox="0 0 12 18" fill="none" stroke="currentColor" stroke-width="1.68">
			<path d={GLYPHS[digit]} stroke-linecap="square" stroke-linejoin="round" />
		</svg>
	{/each}
</span>

<style>
	.byte {
		position: relative;
		display: flex;
		gap: 0.59cqw;
	}

	svg {
		width: 2.88cqw;
		height: 4.7cqw;
		flex: none;
		overflow: visible;
	}

	.changed {
		color: var(--color-change);
	}

	/* Colour alone would not carry the difference. */
	.changed::after {
		content: '';
		position: absolute;
		inset: auto 0 -0.96cqw;
		height: 2px;
		background: currentColor;
	}

	@container (max-width: 640px) {
		svg {
			width: 2.92cqw;
			height: 5.1cqw;
		}
	}

	@media (prefers-reduced-motion: no-preference) {
		.changed {
			animation: land 0.36s cubic-bezier(0.15, 0.55, 0.3, 1);
		}

		@keyframes land {
			from {
				transform: translateY(-8px);
				opacity: 0.2;
			}
		}
	}
</style>
