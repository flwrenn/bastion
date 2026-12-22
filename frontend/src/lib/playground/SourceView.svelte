<script lang="ts">
	import { highlight } from './highlight';

	let {
		source,
		line,
		tone,
		removed
	}: {
		source: { firstLine: number; lines: string[] };
		/** Line to mark and keep in view. */
		line: number;
		tone: 'reading' | 'allowed' | 'blocked' | 'breached' | 'failed';
		/** Lines of the checks taken out of the contract. */
		removed: number[];
	} = $props();

	let port: HTMLDivElement;

	const rows = $derived(
		source.lines.map((text, i) => ({ number: source.firstLine + i, tokens: highlight(text) }))
	);
	/** Each check spans its `if`, its `return` and the closing brace. */
	const gone = $derived(new Set(removed.flatMap((first) => [first, first + 1, first + 2])));

	$effect(() => {
		const row = port.querySelector<HTMLElement>(`[data-line="${line}"]`);
		if (!row) return;
		// Scroll the panel only. scrollIntoView would move the page under the reader.
		port.scrollTop = row.offsetTop - (port.clientHeight - row.offsetHeight) * 0.52;
	});
</script>

<section class="code" aria-label="The Solidity that checks the message">
	<h3>
		<a href="https://github.com/flwrenn/bastion/blob/main/contracts/src/SmartAccount.sol">
			SmartAccount.sol
		</a>
	</h3>
	<!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrollable region needs keyboard focus) -->
	<div class="port" bind:this={port} tabindex="0" role="region" aria-label="Source code">
		{#each rows as { number, tokens } (number)}
			<div
				class={['line', number === line && tone]}
				class:gone={gone.has(number)}
				data-line={number}
			>
				<span class="number">{number}</span>
				<code
					>{#each tokens as { text, kind }, i (i)}<span class={kind}>{text}</span>{/each}</code
				>
			</div>
		{/each}
	</div>
</section>

<style>
	.code {
		display: flex;
		flex-direction: column;
		min-width: 0;
		border-top: 1px solid var(--color-line);
	}

	h3 {
		padding: 14px clamp(16px, 2.1vw, 36px) 10px;
		font-size: 15px;
		letter-spacing: -0.01em;
	}

	a {
		text-decoration: underline;
		text-decoration-color: var(--color-line);
		text-underline-offset: 4px;
	}

	a:hover {
		text-decoration-color: currentColor;
	}

	/* Sized by the panel beside it, never by its own 40 lines. */
	.port {
		position: relative;
		flex: 1 1 0;
		min-height: 250px;
		overflow: auto;
		overscroll-behavior: contain;
		padding-bottom: 14px;
		font: 13px/1.68 var(--font-mono);
		letter-spacing: -0.025em;
		scrollbar-width: thin;
		scrollbar-color: #b9c7e0 transparent;
	}

	.port:focus-visible {
		outline-offset: -3px;
	}

	.line {
		display: grid;
		grid-template-columns: 52px minmax(0, 1fr);
		min-height: 1.65em;
		padding: 1px 18px 1px 0;
		border-left: 4px solid transparent;
	}

	.number {
		padding-right: 13px;
		text-align: right;
		color: #616f86;
		user-select: none;
	}

	code {
		font: inherit;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}

	.comment {
		font-style: italic;
		color: #546781;
	}

	.keyword {
		color: #74339f;
	}

	.value {
		color: #1953b2;
	}

	.gone {
		border-color: var(--color-bad);
	}

	.gone code,
	.gone code * {
		text-decoration: line-through;
		color: var(--color-mute);
	}

	.reading {
		border-color: var(--color-cobalt);
		background: #e2ebff;
	}

	.allowed {
		border-color: var(--color-ok);
		background: var(--color-ok-wash);
	}

	.blocked,
	.breached {
		border-color: var(--color-bad);
		background: var(--color-bad-wash);
	}

	.failed {
		border-color: var(--color-warn);
		background: var(--color-warn-wash);
	}

	:is(.reading, .allowed, .blocked, .breached, .failed) .number {
		font-weight: 700;
		color: inherit;
	}

	@media (max-width: 480px) {
		.port {
			font-size: 12px;
		}

		.line {
			grid-template-columns: 40px minmax(0, 1fr);
			padding-right: 10px;
		}

		.number {
			padding-right: 8px;
		}
	}
</style>
