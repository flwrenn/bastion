<script lang="ts">
	import { ATTEMPTS } from './attempts';
	import type { Playground } from './playground.svelte';
	import { advance, CONFIRMATIONS, record, REORG_WINDOW, type History } from './reorg';

	let { playground }: { playground: Playground } = $props();

	const COLUMNS = 8;

	const run = $derived(playground.run);
	const block = $derived(run.blockNumber);
	/** Starts over whenever another operation reaches a block, but not for a replay. */
	let recorded: History | null = $derived(block === null ? null : record(block));
	/** Nothing to show until the operation has finished its route. */
	const history = $derived(playground.step === null ? recorded : null);

	type Scene = { title: string; text: string; button: string; act: () => void };

	const scene: Scene = $derived.by(() => {
		if (playground.step !== null) {
			return {
				title: 'Not in the history yet',
				text: 'The account is still reading the operation. Nothing is written down before it reaches a block.',
				button: 'Skip to the result',
				act: () => playground.skip()
			};
		}
		if (!history) {
			const text =
				'A refused operation leaves nothing on the chain, so there is nothing to write down. Send one that gets through, then try to make the history lose it.';
			return playground.keyStatus === 'active'
				? {
						title: 'It never reached a block',
						text,
						button: 'Send the allowed call',
						act: () => playground.try('addOne')
					}
				: {
						title: 'It never reached a block',
						text: `${text} The app needs a working key first.`,
						button: 'Give the app a new key and send it',
						act: playground.issueKey
					};
		}
		const { chain, phase } = history;
		const next = () => (recorded = recorded && advance(recorded));
		switch (phase) {
			case 'recorded':
				return chain.replaced
					? {
							title: 'Back in the history, counted once',
							text: `Block ${chain.operation} is deep enough now, so the next pass wrote the row again. Same operation, new block, still one row.`,
							button: 'Replace the latest blocks again',
							act: next
						}
					: {
							title: 'Now take its block away',
							text: `Block ${chain.operation} is ${CONFIRMATIONS} blocks deep, so your operation has its row. But a chain can drop its latest blocks and carry on from different ones. That is a reorg, and it can leave a history wrong.`,
							button: 'Replace the latest blocks',
							act: next
						};
			case 'replaced':
				return {
					title: `Block ${history.row} is gone`,
					text: `Other blocks took its place, and your operation is in block ${chain.operation} now. The history still points at a block that no longer exists.`,
					button: 'Let the indexer read again',
					act: next
				};
			case 'withdrawn':
				return {
					title: 'The row is withdrawn',
					text: `Each pass starts ${REORG_WINDOW} blocks before the last one ended and replaces what it wrote there. Your operation is not in those blocks any more, and block ${chain.operation} is still too new to read.`,
					button: 'Add the next block',
					act: next
				};
		}
	});

	/** The chain, drawn from two blocks before the last reorg or the operation. */
	const view = $derived.by(() => {
		if (!history) return null;
		const { chain, scan, phase } = history;
		const first = (chain.replaced?.from ?? chain.operation) - 2;
		const column = (number: number) => number - first + 1;
		const numbers = (from: number, to: number) =>
			Array.from({ length: to - from + 1 }, (_, i) => from + i);
		const forked = chain.replaced?.from ?? Infinity;
		return {
			column,
			blocks: numbers(first, chain.tip).map((number) => ({
				number,
				key: number < forked ? `${number}` : `${forked}/${number}`,
				fresh: number >= forked,
				tooNew: number > chain.tip - CONFIRMATIONS,
				operation: number === chain.operation
			})),
			replaced: chain.replaced ? numbers(chain.replaced.from, chain.replaced.to) : [],
			// The last pass read the old chain, so it says nothing about the new one.
			scan: phase === 'replaced' ? null : { from: Math.max(first, scan.from), to: scan.to },
			tooNewFrom: chain.tip - CONFIRMATIONS + 1,
			tip: chain.tip
		};
	});

	const count = $derived.by(() => {
		switch (history?.phase) {
			case 'recorded':
				return 'Your operation is counted once';
			case 'replaced':
				return 'Your operation is counted at a lost block';
			default:
				return 'Your operation is not counted';
		}
	});
</script>

<section class="reorg" aria-labelledby="reorg-title">
	<div class="story">
		<div class="words" aria-live="polite">
			<h3 id="reorg-title">{scene.title}</h3>
			<p>{scene.text}</p>
		</div>
		<!-- One button for every step, so focus stays put while its label changes. -->
		<button type="button" onclick={() => scene.act()}>{scene.button}</button>
		<!-- With a history on show, the button only moves the staged chain along. -->
		{#if playground.status === 'failed' && !history}
			<p class="failure">Nothing ran. Reload the page to try again.</p>
		{/if}
		<p class="note">
			A staged example of the rule in Bastion’s
			<a href="https://github.com/flwrenn/bastion/blob/main/indexer/internal/indexer/indexer.go"
				>Go indexer</a
			>, which is not running on this page.
		</p>
	</div>

	<div class="board">
		{#if view}
			<h4>The chain</h4>
			<div class="chain" style:--columns={COLUMNS}>
				{#if view.scan}
					<p
						class="span"
						style:grid-column="{view.column(view.scan.from)} / {view.column(view.scan.to) + 1}"
					>
						Read in this pass
					</p>
				{/if}
				<p
					class="span new"
					style:grid-column="{view.column(view.tooNewFrom)} / {view.column(view.tip) + 1}"
				>
					Too new to read
				</p>
				{#each view.blocks as { number, key, fresh, tooNew, operation } (key)}
					<div
						class="block"
						class:fresh
						class:too-new={tooNew}
						class:operation
						style:--column={view.column(number)}
					>
						<span class="sr-only">Block</span>
						{number}
						{#if operation}<span class="sr-only">, holds your operation</span>{/if}
					</div>
				{/each}
				{#if view.replaced.length}
					<p class="lost">Replaced</p>
					{#each view.replaced as number (`${view.replaced[0]}/${number}`)}
						<div
							class="old block"
							class:operation={number === view.replaced[0]}
							style:--column={view.column(number)}
						>
							<span class="sr-only">Replaced block</span>
							{number}
						</div>
					{/each}
				{/if}
			</div>
		{/if}

		<div class="ledger">
			<h4>The history</h4>
			<p class={['count', history?.phase]}>{count}</p>
		</div>
		<table>
			<thead>
				<tr>
					<th scope="col">Block</th>
					<th scope="col">Operation</th>
					<th scope="col">Result</th>
					<th scope="col" class="gas">Gas used</th>
				</tr>
			</thead>
			<tbody>
				{#if history && history.row !== null}
					{#key history.row}
						<tr
							class={history.phase}
							class:back={history.chain.replaced && history.phase === 'recorded'}
						>
							<td>{history.row}</td>
							<td>{ATTEMPTS[run.attempt].label}</td>
							<td>{run.outcome === 'executed' ? 'Succeeded' : 'Failed'}</td>
							<td class="gas">{run.gasUsed?.toLocaleString('en-US')}</td>
						</tr>
					{/key}
				{:else}
					<tr class="empty">
						<td colspan="4">No row for your operation</td>
					</tr>
				{/if}
			</tbody>
		</table>
		{#if history}
			<p class="commit">
				{#if history.phase === 'replaced'}
					The indexer has not looked at the new blocks yet.
				{:else}
					One database transaction: drop every row from block {history.scan.from} up, write them again
					from the chain as it is now, move the bookmark to block {history.scan.to}. A reader sees
					all of it or none.
				{/if}
			</p>
		{/if}
	</div>
</section>

<style>
	/* Its columns follow the width of the card it closes, like the route above it. */
	.reorg {
		display: grid;
		gap: 26px 56px;
		padding: 24px 18px 26px;
		background: var(--color-cobalt-wash);
	}

	h3 {
		font-size: clamp(22px, 2vw, 28px);
		line-height: 1.15;
	}

	/* The button is pressed several times in a row, so the text above it keeps its height. */
	.words {
		min-height: 156px;
	}

	.words p {
		margin-top: 8px;
		max-width: 60ch;
		font-size: 16px;
		line-height: 1.48;
	}

	.story button {
		width: 100%;
		min-height: 52px;
		margin-top: 18px;
		padding: 0 24px;
		border-radius: 9px;
		font-size: 16px;
		font-weight: 700;
		color: white;
		background: var(--color-cobalt);
	}

	.story button:hover {
		background: var(--color-cobalt-deep);
	}

	.failure {
		margin-top: 12px;
		font-size: 15px;
		font-weight: 600;
		color: var(--color-bad);
	}

	.note {
		margin-top: 16px;
		font-size: 14px;
		line-height: 1.45;
		color: var(--color-soft);
	}

	.note a {
		text-decoration: underline;
		text-underline-offset: 3px;
	}

	.note a:hover {
		color: var(--color-cobalt);
	}

	.board {
		align-self: start;
		min-width: 0;
		padding: 16px 14px 16px;
		border-radius: 12px;
		background: white;
	}

	h4 {
		font-size: 16px;
		font-weight: 700;
		letter-spacing: -0.02em;
	}

	.chain {
		display: grid;
		grid-template-columns: repeat(var(--columns), minmax(0, 1fr));
		grid-template-rows: auto 42px 42px;
		gap: 5px 4px;
		margin-top: 6px;
	}

	.span {
		grid-row: 1;
		padding-bottom: 5px;
		border-bottom: 3px solid var(--color-ink);
		font-size: 13px;
		line-height: 1.3;
		white-space: nowrap;
	}

	.span.new {
		border-bottom-style: dotted;
		border-color: #8b9ab4;
		color: var(--color-mute);
	}

	.block {
		grid-column: var(--column);
		grid-row: 2;
		display: grid;
		place-items: center;
		border: 1.5px solid var(--color-ink);
		border-radius: 5px;
		font-size: 15px;
		font-weight: 600;
		background: white;
	}

	.block.too-new {
		border-color: #8b9ab4;
		border-style: dashed;
	}

	.block.operation {
		border-color: var(--color-cobalt);
		border-style: solid;
		color: white;
		background: var(--color-cobalt);
	}

	.block.old {
		grid-row: 3;
		border: 1.5px solid #b8c5da;
		text-decoration: line-through;
		color: var(--color-mute);
		background: var(--color-paper);
	}

	.block.old.operation {
		border-color: var(--color-cobalt);
		color: var(--color-cobalt);
	}

	.lost {
		grid-column: 1 / span 2;
		grid-row: 3;
		align-self: center;
		font-size: 14px;
		color: var(--color-mute);
	}

	.ledger {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 0 16px;
	}

	.chain + .ledger {
		margin-top: 18px;
	}

	.count {
		font-size: 15px;
		font-weight: 700;
	}

	.count.recorded {
		color: var(--color-ok);
	}

	.count.replaced {
		color: var(--color-warn);
	}

	table {
		width: 100%;
		margin-top: 6px;
		border-collapse: collapse;
		font-size: 15px;
		line-height: 1.3;
	}

	th {
		padding: 5px 6px;
		font-size: 13px;
		font-weight: 500;
		text-align: left;
		color: var(--color-mute);
	}

	td {
		height: 46px;
		padding: 4px 6px;
		border-top: 1px solid var(--color-line);
		font-weight: 600;
	}

	/* The same cobalt as the block it was read from. */
	.recorded td {
		color: white;
		background: var(--color-cobalt);
	}

	.gas {
		white-space: nowrap;
		text-align: right;
	}

	.replaced td {
		background: var(--color-warn-wash);
	}

	.replaced td:first-child {
		text-decoration: line-through;
	}

	.empty td {
		border: 0;
		outline: 1.5px dashed #8b9ab4;
		outline-offset: -2px;
		color: var(--color-mute);
		background: none;
	}

	.commit {
		min-height: 4.5em;
		margin-top: 10px;
		font-size: 14px;
		line-height: 1.5;
		color: var(--color-soft);
	}

	@container (max-width: 340px) {
		.board {
			padding-inline: 8px;
		}

		.span {
			font-size: 11px;
		}

		table {
			font-size: 13px;
		}

		th,
		td {
			padding-inline: 3px;
		}
	}

	@container (min-width: 600px) {
		.reorg {
			padding: 30px;
		}

		.words {
			min-height: 108px;
		}

		.story button {
			width: auto;
		}

		.board {
			padding: 20px 22px;
		}

		th:first-child,
		td:first-child {
			width: 84px;
			padding-left: 14px;
		}
	}

	@container (min-width: 1000px) {
		.reorg {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1.12fr);
		}

		.words {
			min-height: 118px;
		}
	}

	@media (prefers-reduced-motion: no-preference) {
		.fresh {
			animation: arrive 0.32s ease-out backwards;
			animation-delay: calc((var(--column) - 3) * 60ms);
		}

		.old {
			animation: drop 0.32s ease-in backwards;
		}

		.back td {
			animation: settle 0.6s ease-out;
		}
	}

	@keyframes arrive {
		from {
			opacity: 0;
			transform: translateX(24px);
		}
	}

	@keyframes drop {
		from {
			transform: translateY(-47px);
		}
	}

	@keyframes settle {
		from {
			background: var(--color-cobalt-wash);
		}
	}
</style>
