<script lang="ts">
	import type { Hex } from 'viem';
	import AllBytes from './AllBytes.svelte';
	import ByteInput from './ByteInput.svelte';
	import HexByte from './HexByte.svelte';
	import type { Field } from './message';
	import type { Playground } from './playground.svelte';

	let {
		playground,
		selected,
		onselect,
		onback,
		onsend
	}: {
		playground: Playground;
		selected: Field | null;
		onselect: (field: Field | null) => void;
		/** Leave the selected field. The button for it goes away, so the caller moves the focus. */
		onback: () => void;
		onsend: () => void;
	} = $props();

	let allBytes: AllBytes;

	const writing = $derived(playground.draft !== null);
	const message = $derived(playground.draftMessage ?? playground.message);
	const unread = $derived(message.bytes.length - 4);

	const position = ([start, end]: Field['span']) => `${start}–${end - 1}`;
	const plural = (count: number) => `${count} byte${count === 1 ? '' : 's'}`;
	const write = (at: number, hex: Hex) => playground.write(at, hex);
	const valueOf = ({ span }: Field) => `0x${message.bytes.slice(...span).join('')}`;
</script>

{#snippet title({ label, span }: Field)}
	{label}
	<span class="position"><span class="sr-only">bytes </span>{position(span)}</span>
{/snippet}

{#snippet meaning(field: Field)}
	<svg class="brace" viewBox="0 0 160 12" preserveAspectRatio="none" aria-hidden="true">
		<path d="M1 1V5H75L80 10L85 5H159V1" vector-effect="non-scaling-stroke" />
	</svg>
	<span class="meaning">{field.reading}</span>
{/snippet}

{#snippet field(field: Field, live: boolean)}
	{#if writing}
		<div class="field" class:active={selected === field} role="group" aria-label={field.label}>
			<button type="button" class="ruler" onclick={() => onselect(field)}>
				{@render title(field)}
			</button>
			<div class="hex">
				{#each field.shown as item, i (i)}
					{#if typeof item === 'number'}
						<ByteInput
							drawn
							at={item}
							byte={message.bytes[item]}
							changed={message.changed[item]}
							onwrite={write}
							onselect={() => onselect(field)}
							{onsend}
						/>
					{:else}
						<button
							type="button"
							class="gap"
							class:changed={item.changed}
							aria-label="Show the bytes in between"
							onclick={() => allBytes.open()}>··</button
						>
					{/if}
				{/each}
			</div>
			{@render meaning(field)}
		</div>
	{:else}
		<button
			type="button"
			class="field"
			class:active={selected === field || (live && playground.step === field.check)}
			aria-pressed={selected === field}
			onclick={() => onselect(selected === field ? null : field)}
		>
			<span class="ruler">{@render title(field)}</span>
			<span class="hex" aria-hidden="true">
				{#each field.shown as item, i (i)}
					{#if typeof item === 'number'}
						<HexByte byte={message.bytes[item]} changed={message.changed[item]} />
					{:else}
						<span class="gap" class:changed={item.changed}>··</span>
					{/if}
				{/each}
			</span>
			{@render meaning(field)}
		</button>
	{/if}
{/snippet}

<section class="strip" aria-label="The message the app signed">
	<header>
		<h2>The app’s message <span class="size">{message.bytes.length} bytes</span></h2>
		<button type="button" class="all" onclick={() => allBytes.open()}>All bytes</button>
	</header>

	<!-- Rebuilt for each operation sent, so its changed bytes land again. -->
	{#key playground.sent}
		<div data-bytes>
			<div class="row head">
				{#each message.head as item (item.id)}
					{@render field(item, true)}
				{/each}
				{#if !message.tail.length}
					<p class="stops">
						{writing
							? 'This is not one ordinary call any more, so the other bytes mean something else.'
							: playground.run.checksRun > 2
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
					{#each message.tail as item (item.id)}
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
						{!writing && playground.run.outcome === 'executed'
							? 'Solidity read'
							: 'Solidity would read'}
					</p>
					{#each message.detour as item (item.id)}
						{@render field(item, false)}
					{/each}
				</div>
			{/if}
		</div>
	{/key}

	<footer>
		{#if selected}
			<p><strong>Line {playground.checks[selected.check]}.</strong> {selected.note}</p>
			{#if writing}
				<div class="choices" role="group" aria-label="Values to try">
					{#each selected.choices as { label, bytes } (label)}
						<button
							type="button"
							class="all"
							aria-pressed={valueOf(selected) === bytes.toLowerCase()}
							onclick={() => write(selected.span[0], bytes)}>{label}</button
						>
					{/each}
				</div>
			{:else}
				<button type="button" class="all" onclick={onback}>Back to the result</button>
			{/if}
		{:else if writing}
			<p>Select a byte to see what it is for. The dots stand for bytes left out here.</p>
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

<AllBytes bind:this={allBytes} {playground} {message} {onsend} />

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

	footer {
		flex-wrap: wrap;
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

	button.field:hover {
		background: #ffffff16;
	}

	.active {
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

	button.gap {
		align-self: stretch;
	}

	.gap.changed {
		opacity: 1;
		color: var(--color-change);
		border-bottom: 2px solid;
	}

	.choices {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}

	.choices [aria-pressed='true'] {
		color: var(--color-cobalt);
		background: white;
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
		flex: 1 1 22ch;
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
