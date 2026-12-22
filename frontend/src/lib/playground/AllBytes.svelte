<script lang="ts">
	import type { Message, Span } from './message';

	let { message }: { message: Message } = $props();

	let dialog: HTMLDialogElement;

	export function open() {
		dialog.showModal();
	}

	/** The named fields in order, with whatever lies between them as unnamed groups. */
	const groups = $derived.by(() => {
		const fields = [...message.head, ...message.tail, ...message.detour];
		const found: { title: string; span: Span }[] = [];
		let cursor = 0;
		for (const { label, reading, span } of fields) {
			if (span[0] > cursor) found.push({ title: 'Padding', span: [cursor, span[0]] });
			found.push({ title: `${label}: ${reading}`, span });
			cursor = span[1];
		}
		if (cursor < message.bytes.length) {
			found.push({ title: 'The rest', span: [cursor, message.bytes.length] });
		}
		return found;
	});
</script>

<!-- A click on the dialog itself, not its contents, lands on the backdrop. -->
<dialog
	bind:this={dialog}
	aria-labelledby="all-bytes"
	onclick={(event) => event.target === dialog && dialog.close()}
>
	<div class="sheet">
		<header>
			<h2 id="all-bytes">All {message.bytes.length} bytes</h2>
			<button type="button" onclick={() => dialog.close()}>Close</button>
		</header>
		<p>
			Each pair of characters is one byte, counted from zero. Yellow marks the bytes that differ
			from “Add one”.
		</p>
		{#each groups as { title, span } (span[0])}
			<h3>{title} <span>{span[0]}–{span[1] - 1}</span></h3>
			<code>
				{#each message.bytes.slice(...span) as byte, i (i)}
					{#if message.changed[span[0] + i]}<mark>{byte}</mark>{:else}<span>{byte}</span>{/if}
				{/each}
			</code>
		{/each}
	</div>
</dialog>

<style>
	dialog {
		width: min(92vw, 700px);
		max-height: 84vh;
		margin: auto;
		overflow: auto;
		overscroll-behavior: contain;
		border-radius: 16px;
		color: var(--color-ink);
		background: white;
		box-shadow: 0 18px 80px #00000035;
	}

	dialog::backdrop {
		background: #0b1c48a8;
	}

	.sheet {
		padding: 0 24px 24px;
	}

	header {
		position: sticky;
		top: 0;
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 14px 0;
		background: white;
	}

	h2 {
		font-size: 21px;
	}

	button {
		min-height: 36px;
		padding: 0 14px;
		border-radius: 8px;
		font-size: 14px;
		font-weight: 600;
		background: var(--color-paper);
	}

	p {
		max-width: 62ch;
		line-height: 1.5;
	}

	h3 {
		margin-top: 20px;
		font-size: 16px;
		letter-spacing: -0.01em;
	}

	h3 span {
		margin-left: 6px;
		font-size: 14px;
		font-weight: 500;
		color: var(--color-mute);
	}

	code {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 8px;
		padding: 8px 0;
		font: 16px/1.45 var(--font-mono);
	}

	mark {
		color: inherit;
		background: var(--color-change);
		box-shadow: 0 0 0 2px var(--color-change);
		text-decoration: underline;
		text-underline-offset: 2px;
	}
</style>
