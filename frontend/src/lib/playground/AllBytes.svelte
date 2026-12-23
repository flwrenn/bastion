<script lang="ts">
	import ByteInput from './ByteInput.svelte';
	import { canGrow } from './draft';
	import type { Message, Span } from './message';
	import type { Playground } from './playground.svelte';

	let {
		playground,
		message,
		onsend
	}: { playground: Playground; message: Message; onsend: () => void } = $props();

	const writing = $derived(playground.draft !== null);

	let dialog: HTMLDialogElement;

	export function open() {
		dialog.showModal();
	}

	/** The named fields in order, with whatever lies between them as unnamed groups. */
	const groups = $derived.by(() => {
		const fields = [...message.head, ...message.tail, ...message.detour].sort(
			(a, b) => a.span[0] - b.span[0]
		);
		const found: { title: string; span: Span }[] = [];
		let cursor = 0;
		for (const { label, reading, span } of fields) {
			// An offset can point back into bytes that another field already shows.
			if (span[0] < cursor) continue;
			if (span[0] > cursor) found.push({ title: 'Other bytes', span: [cursor, span[0]] });
			found.push({ title: `${label}: ${reading}`, span });
			cursor = span[1];
		}
		if (cursor < message.bytes.length) {
			found.push({ title: 'The rest', span: [cursor, message.bytes.length] });
		}
		return found;
	});

	function send() {
		dialog.close();
		onsend();
	}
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
			<div class="buttons">
				{#if writing}
					<button type="button" class="send" onclick={send}>Send it</button>
				{:else}
					<button type="button" onclick={() => playground.edit()}>Edit</button>
				{/if}
				<button type="button" onclick={() => dialog.close()}>Close</button>
			</div>
		</header>
		<p>
			Each pair of characters is one byte, counted from zero. Yellow marks the bytes that differ
			from “Add one”.
			{#if writing}Type over any of them, or paste several at once.{/if}
		</p>
		<div data-bytes>
			{#each groups as { title, span } (span[0])}
				<h3>{title} <span>{span[0]}–{span[1] - 1}</span></h3>
				<code>
					{#each message.bytes.slice(...span) as byte, i (i)}
						{@const at = span[0] + i}
						{#if writing}
							<ByteInput
								{at}
								{byte}
								changed={message.changed[at]}
								onwrite={(at, hex) => playground.write(at, hex)}
								onsend={send}
							/>
						{:else if message.changed[at]}<mark>{byte}</mark>{:else}<span>{byte}</span>{/if}
					{/each}
				</code>
			{/each}
		</div>
		{#if writing}
			<button
				type="button"
				disabled={!canGrow(message.bytes)}
				onclick={() => playground.growDraft()}>Add 32 bytes at the end</button
			>
		{/if}
	</div>
</dialog>

<style>
	dialog {
		width: min(92vw, 700px);
		max-height: 84vh;
		margin: auto;
		overflow: auto;
		overscroll-behavior: contain;
		/* The title stays on top, so a byte reached with the keyboard stops below it. */
		scroll-padding-top: 110px;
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
		z-index: 1;
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 14px 0;
		background: white;
	}

	.buttons {
		display: flex;
		gap: 8px;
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

	button:disabled {
		color: var(--color-mute);
		cursor: not-allowed;
	}

	.send {
		color: white;
		background: var(--color-cobalt);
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
