<script lang="ts">
	import AllBytes from './AllBytes.svelte';
	import HexByte from './HexByte.svelte';
	import type { Field } from './message';
	import type { Playground } from './playground.svelte';

	let {
		playground,
		selected,
		onselect,
		onback
	}: {
		playground: Playground;
		selected: Field | null;
		onselect: (field: Field | null) => void;
		/** Leave the selected field. The button for it goes away, so the caller moves the focus. */
		onback: () => void;
	} = $props();

	let allBytes: AllBytes;

	const message = $derived(playground.message);
	const unread = $derived(message.bytes.length - 4);

	const position = ([start, end]: Field['span']) => `${start}–${end - 1}`;
	const plural = (count: number) => `${count} byte${count === 1 ? '' : 's'}`;
</script>

{#snippet field(field: Field, live: boolean)}
	<button
		type="button"
		class="field"
		class:reading={live && playground.step === field.check}
		aria-pressed={selected === field}
		onclick={() => onselect(selected === field ? null : field)}
	>
		<span class="ruler">
			{field.label}
			<span class="position"><span class="sr-only">bytes </span>{position(field.span)}</span>
		</span>
		<span class="hex" aria-hidden="true">
			{#each field.shown as index, i (i)}
				{#if index === null}
					<span class="gap">··</span>
				{:else}
					<HexByte byte={message.bytes[index]} changed={message.changed[index]} />
				{/if}
			{/each}
		</span>
		<svg class="brace" viewBox="0 0 160 12" preserveAspectRatio="none" aria-hidden="true">
			<path d="M1 1V5H75L80 10L85 5H159V1" vector-effect="non-scaling-stroke" />
		</svg>
		<span class="meaning">{field.reading}</span>
	</button>
{/snippet}

<section class="strip" aria-label="The message the app signed">
	<header>
		<h2>The message <span class="size">{message.bytes.length} bytes</span></h2>
		<button type="button" class="all" onclick={() => allBytes.open()}>All bytes</button>
	</header>

	<!-- Rebuilt for each operation sent, so its changed bytes land again. -->
	{#key playground.sent}
		<div class="row head">
			{#each message.head as item (item.span[0])}
				{@render field(item, true)}
			{/each}
			{#if !message.tail.length}
				<p class="stops">
					{playground.run.checksRun > 2
						? 'That check is gone, so the account reads on as if this were one call.'
						: playground.run.checksRun === 2
							? `The account stops here. The other ${unread} bytes are never read.`
							: 'The account refused the key first, so it read none of this.'}
				</p>
			{/if}
		</div>
		{#if !message.tail.length}
			<p class="unread" aria-hidden="true">{message.bytes.slice(4).join(' ')}</p>
		{:else}
			<div class="row tail">
				{#each message.tail as item (item.span[0])}
					{@render field(item, true)}
				{/each}
			</div>
		{/if}
		{#if message.detour.length}
			<div class="row tail">
				<p class="fork">
					<svg viewBox="0 0 58 47" aria-hidden="true">
						<path d="M4 1V25Q4 36 15 36H53M44 27L53 36L44 45" />
					</svg>
					{playground.run.outcome === 'executed' ? 'Solidity read' : 'Solidity would read'}
				</p>
				{#each message.detour as item (item.span[0])}
					{@render field(item, false)}
				{/each}
			</div>
		{/if}
	{/key}

	<footer>
		{#if selected}
			<p><strong>Line {playground.checks[selected.check]}.</strong> {selected.note}</p>
			<button type="button" class="all" onclick={onback}>Back to the result</button>
		{:else if message.edited || message.appended}
			<span class="swatch" aria-hidden="true"></span>
			<p>
				<strong>
					{plural(message.edited)} changed{message.appended ? `, ${message.appended} added` : ''}
				</strong>
				compared with “Add one”.
			</p>
		{:else if playground.run.attempt === 'addOne'}
			<p>Select any part to see the line of Solidity that checks it.</p>
		{:else}
			<p>Byte for byte the same message as “Add one”.</p>
		{/if}
	</footer>
</section>

<AllBytes bind:this={allBytes} {message} />

<style>
	.strip {
		container-type: inline-size;
		min-width: 0;
		display: flex;
		flex-direction: column;
		padding: 0 clamp(14px, 2.4vw, 42px);
		color: white;
		background: var(--color-cobalt);
	}

	.strip :focus-visible {
		outline-color: var(--color-change);
	}

	header,
	footer {
		display: flex;
		align-items: center;
		gap: 10px;
	}

	header {
		justify-content: space-between;
		padding: 13px 0;
		border-bottom: 1px solid #ffffff4d;
	}

	h2 {
		font-size: 21px;
	}

	.size {
		margin-left: 8px;
		font-size: 14px;
		font-weight: 500;
		letter-spacing: 0;
		color: #e3eaff;
	}

	.all {
		flex: none;
		min-height: 36px;
		padding: 0 12px;
		border-radius: 7px;
		font-size: 14px;
		font-weight: 600;
		background: #ffffff1a;
	}

	.all:hover {
		background: #ffffff2e;
	}

	.row {
		display: grid;
		gap: 3.3cqw;
		margin: 0 -1.5cqw;
		padding: 12px 0;
	}

	.head {
		grid-template-columns: 1.15fr 1.37fr 0.72fr;
	}

	.tail {
		grid-template-columns: 0.94fr 0.9fr 1.4fr;
		border-top: 1px solid #ffffff40;
	}

	.field {
		display: flex;
		flex-direction: column;
		min-width: 0;
		padding: 9px 1.5cqw 10px;
		border-radius: 9px;
	}

	.field:hover {
		background: #ffffff16;
	}

	.reading,
	.field[aria-pressed='true'] {
		background: var(--color-cobalt-deep);
		box-shadow: 0 0 0 1.5px #a5baff;
	}

	.ruler {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 4px;
		font-size: clamp(13px, 1.95cqw, 16px);
		font-weight: 600;
	}

	.position {
		font-size: 0.92em;
		font-weight: 500;
		white-space: nowrap;
		color: #d1ddff;
	}

	.hex {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 1.31cqw;
		height: clamp(41px, 8.55cqw, 82px);
	}

	.gap {
		font-size: 1.75cqw;
		line-height: 1;
		opacity: 0.85;
	}

	.brace {
		display: block;
		width: 100%;
		height: 12px;
		overflow: visible;
	}

	.brace path {
		fill: none;
		stroke: #b6ccff;
		stroke-width: 1.35;
	}

	.meaning {
		margin-top: 5px;
		font-size: clamp(14px, 2.55cqw, 21px);
		font-weight: 600;
		line-height: 1.3;
		letter-spacing: -0.02em;
		text-align: center;
		text-wrap: balance;
	}

	.stops {
		grid-column: span 2;
		align-self: center;
		max-width: 34ch;
		font-size: clamp(14px, 2.25cqw, 19px);
		font-weight: 600;
		line-height: 1.35;
	}

	.unread {
		padding: 14px 0 18px;
		border-top: 1px solid #ffffff40;
		font: 12.5px/1.75 var(--font-mono);
		overflow-wrap: break-word;
		color: #b6ccff;
	}

	.fork {
		display: flex;
		align-items: center;
		gap: 10px;
		padding-left: 1.5cqw;
		font-size: clamp(12px, 2.25cqw, 19px);
		font-weight: 600;
		line-height: 1.3;
		color: #fff4bb;
	}

	.fork svg {
		flex: none;
		width: 34%;
		max-width: 66px;
	}

	.fork path {
		fill: none;
		stroke: var(--color-change);
		stroke-width: 2.4;
	}

	footer {
		min-height: 62px;
		margin-top: auto;
		padding: 12px 0;
		border-top: 1px solid #ffffff4d;
		font-size: 14px;
		line-height: 1.4;
		color: #e3eaff;
	}

	footer p {
		flex: 1;
	}

	footer strong {
		font-weight: 700;
		color: white;
	}

	.swatch {
		flex: none;
		width: 12px;
		height: 12px;
		border-radius: 2px;
		background: var(--color-change);
	}

	@container (max-width: 640px) {
		.row {
			gap: 1cqw;
			padding: 9px 0;
		}

		.head {
			grid-template-columns: 1.2fr 1.29fr 0.76fr;
		}

		.tail {
			grid-template-columns: 0.93fr 0.9fr 1.42fr;
		}

		.field {
			padding: 6px 0.65cqw;
		}

		.ruler {
			flex-direction: column;
			gap: 1px;
		}

		.fork {
			flex-direction: column;
			justify-content: center;
			gap: 5px;
			text-align: center;
		}
	}
</style>
