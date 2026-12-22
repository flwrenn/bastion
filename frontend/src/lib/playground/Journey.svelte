<script lang="ts">
	import { ATTEMPTS } from './attempts';
	import type { Playground } from './playground.svelte';
	import Reorg from './Reorg.svelte';
	import {
		openingStop,
		PLACES,
		readsChange,
		readStop,
		routeOf,
		routeUpTo,
		stateAt,
		STOPS,
		type Route
	} from './route';

	let { playground }: { playground: Playground } = $props();

	const run = $derived(playground.run);
	const message = $derived(playground.message);
	const travelling = $derived(playground.step !== null);
	const route: Route = $derived(
		playground.step === null ? routeOf(run) : routeUpTo(playground.step)
	);

	/**
	 * Names the operation on show. The page repeats its first run once the contracts have
	 * loaded, which must not send a visitor who is already walking back to the start.
	 */
	const shown = $derived([run.attempt, run.key, run.refusedAt, run.blockNumber].join());
	let walk = $state.raw<{ of: string; stop: number } | null>(null);
	const position = $derived(walk?.of === shown ? walk.stop : openingStop(run, playground.removed));

	/** While the checks are replayed, the panel keeps its place and follows along. */
	const readAt = $derived(travelling ? route.end : position);
	const reading = $derived(readStop(STOPS[readAt], { run, message, checks: playground.checks }));
	/** Its name alone, without any remark on the bytes around the address. */
	const target = $derived(message.head.find((field) => field.check === 2)?.reading.split(',')[0]);

	const tabs: HTMLButtonElement[] = $state([]);

	function go(stop: number) {
		playground.skip();
		walk = { of: shown, stop: Math.max(0, Math.min(stop, routeOf(run).last)) };
	}

	function onkeydown(event: KeyboardEvent) {
		const moves: Record<string, number> = {
			ArrowRight: position + 1,
			ArrowDown: position + 1,
			ArrowLeft: position - 1,
			ArrowUp: position - 1,
			Home: 0,
			End: STOPS.length
		};
		// With a modifier these keys belong to the browser, such as Alt and Left for back.
		if (!(event.key in moves) || event.altKey || event.ctrlKey || event.metaKey) return;
		event.preventDefault();
		go(moves[event.key]);
		tabs[position].focus();
	}

	function isRemoved(index: number): boolean {
		const stop = STOPS[index];
		return stop.kind === 'check' && playground.removed.includes(stop.check);
	}

	/** The stretch of road that arrives at a stop. */
	const roadTo = (stop: number) =>
		stop <= route.end ? 'full' : stop <= route.last ? 'thin' : 'ahead';
	/** The stretch that leaves the last stop, down into the history. */
	const roadDown = $derived(
		route.ending === 'recorded' ? 'full' : route.last === STOPS.length - 1 ? 'thin' : 'ahead'
	);

	/** On narrow screens the panel opens under the current stop and pushes the rest down. */
	const rowOf = (stop: number) => stop + 1 + (stop > position ? 1 : 0);

	/** In pieces, so a narrow panel breaks the line after a bracket and never inside a number. */
	const sourceLine = (line: number) =>
		playground.source.lines[line - playground.source.firstLine].trim().match(/[^(]*\(|[^(]+/g) ??
		[];
</script>

<section class="journey" aria-labelledby="journey-title">
	<h2 id="journey-title">Follow one operation</h2>
	<p class="intro">
		An app with a temporary key to your Ethereum account tried “{ATTEMPTS[run.attempt].label}”. Step
		along its route to see what each stop read, and what it decided.
	</p>

	<div class="card">
		<div class="route" style:--open={position} style:--at={readAt}>
			{#each PLACES as { place, name, from, to } (place)}
				<div
					class={['place', place]}
					class:unreached={from > route.last}
					style:--n={from + 1}
					style:--span={to - from + 1}
					style:--row={rowOf(from)}
					style:--rows={rowOf(to) - rowOf(from) + 1}
					aria-hidden="true"
				>
					{place === 'target' ? (target ?? name) : name}
				</div>
			{/each}

			<div class="road-down" data-road={roadDown} aria-hidden="true"></div>

			<div class="stops" role="tablist" aria-label="Stops on the route" tabindex="-1" {onkeydown}>
				{#each STOPS as stop, i (stop.label)}
					{@const state = stateAt(route, i)}
					{@const removed = isRemoved(i)}
					<button
						bind:this={tabs[i]}
						type="button"
						role="tab"
						id="journey-stop-{i}"
						class={['stop', state]}
						class:gate={stop.kind === 'check' || stop.kind === 'window'}
						class:current={i === readAt}
						class:removed
						data-in={i === 0 ? 'none' : roadTo(i)}
						data-out={i === STOPS.length - 1 ? roadDown : roadTo(i + 1)}
						style:--n={i + 1}
						style:--row={rowOf(i)}
						aria-selected={i === readAt}
						aria-controls="journey-reading"
						tabindex={i === readAt ? 0 : -1}
						aria-disabled={state === 'unreached'}
						onclick={() => state !== 'unreached' && go(i)}
					>
						<span class="mark" aria-hidden="true"></span>
						<span class="label">
							{stop.label}
							{#if readsChange(stop, message)}
								<span class="swatch"
									><span class="sr-only">, reads bytes the app changed</span></span
								>
							{/if}
							{#if removed}<span class="tag">Removed</span>{/if}
							{#if state === 'refused' || state === 'failed'}
								<span class="sr-only">, {state} here</span>
							{/if}
						</span>
					</button>
				{/each}
			</div>

			<div
				class="reading"
				role="tabpanel"
				id="journey-reading"
				aria-labelledby="journey-stop-{readAt}"
				data-road={position === STOPS.length - 1 ? roadDown : roadTo(position + 1)}
			>
				<div class="what">
					<h3>{reading.title}</h3>
					<p>{reading.text}</p>
					{@render result()}
				</div>
				<div class="evidence">
					<dl>
						{#each reading.facts as { label, value, changed } (label)}
							<dt>{label}</dt>
							<dd>
								{#if changed}<mark>{value}</mark>
									<span class="why">changed by the app</span>{:else}{value}{/if}
							</dd>
						{/each}
					</dl>
					{#if reading.lines.length}
						<div class="code" class:gone={isRemoved(readAt)}>
							{#each reading.lines as line (line)}
								<span class="number">{line}</span>
								<code class:hit={!travelling && run.refusedAt !== null && line === run.line}
									>{#each sourceLine(line) as piece, i (i)}{piece}<wbr />{/each}</code
								>
							{/each}
						</div>
					{/if}
				</div>
				<div class="steps">
					<button type="button" disabled={position === 0} onclick={() => go(position - 1)}>
						Back
					</button>
					<button
						type="button"
						disabled={!travelling && position === route.last}
						onclick={() => go(position + 1)}
					>
						Next
					</button>
					<p aria-live="polite">
						{#if !travelling}
							Stop {position + 1} of {route.last + 1}<span class="sr-only"
								>: {STOPS[position].label}</span
							>
						{/if}
					</p>
				</div>
			</div>
		</div>

		<Reorg {playground} />
	</div>
</section>

{#snippet result()}
	{@const { kind } = STOPS[readAt]}
	{@const state = stateAt(route, readAt)}
	{#if travelling}
		<p class="result reading-now">Reading…</p>
	{:else if state === 'refused'}
		<p class="result bad">
			Refused {kind === 'window' ? 'by the EntryPoint' : `on line ${run.line}`}. Nothing past this
			stop ran.
		</p>
	{:else if state === 'failed'}
		<p class="result warn">The request ends here. The chain still keeps a record of it.</p>
	{:else if isRemoved(readAt)}
		<p class="result warn">You took this check out, so nothing stops the request here.</p>
	{:else if kind === 'check' || kind === 'window'}
		<p class="result ok">Passed.</p>
	{/if}
{/snippet}

<style>
	.journey {
		margin-top: clamp(56px, 6.4vw, 96px);
	}

	h2 {
		font-size: clamp(27px, 3vw, 44px);
		line-height: 1.08;
		letter-spacing: -0.045em;
	}

	.intro {
		max-width: 66ch;
		margin: 10px 0 22px;
		font-size: clamp(16px, 1.25vw, 18px);
		line-height: 1.5;
		color: var(--color-soft);
	}

	.card {
		container-type: inline-size;
		overflow: hidden;
		border-radius: 18px;
		background: white;
		box-shadow:
			0 0 0 1px #dce1ed,
			0 6px 26px #00000008;
	}

	/*
	 * The route runs down on narrow cards and across on wide ones. --rail is the centre of
	 * the road, --band its width, and both layouts draw the same two halves per stop.
	 */
	.route {
		--rail: 40px;
		--band: 14px;
		position: relative;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		padding-top: 10px;
	}

	.stops {
		display: contents;
	}

	.place {
		grid-column: 1;
		grid-row: var(--row) / span var(--rows);
		padding: 13px 16px 0;
		font-size: 14px;
		line-height: 20px;
		text-align: right;
		color: var(--color-mute);
	}

	.entry-point {
		margin: 2px 6px -6px;
		padding: 11px 10px 0;
		border-radius: 14px;
		background: var(--color-paper);
		box-shadow: inset 0 0 0 1px var(--color-line);
	}

	.account,
	.target {
		z-index: 1;
		margin: 2px 12px;
		padding: 11px 10px 0;
		border-radius: 9px;
		background: white;
		box-shadow: inset 0 0 0 1.5px var(--color-ink);
	}

	:is(.account, .target).unreached {
		box-shadow: inset 0 0 0 1px var(--color-line);
	}

	.stop {
		position: relative;
		z-index: 2;
		grid-column: 1;
		grid-row: var(--row);
		display: flex;
		align-items: center;
		min-height: 46px;
		padding: 0 0 0 calc(var(--rail) + 30px);
		font-size: 15px;
		line-height: 1.2;
		text-align: left;
		white-space: nowrap;
	}

	.stop:focus-visible {
		outline: none;
	}

	.stop:focus-visible .label {
		outline: 3px solid var(--color-cobalt);
		outline-offset: 2px;
	}

	/* The road: solid where the operation went, dotted where it never arrived. */
	.stop::before,
	.stop::after,
	.reading::before,
	.road-down {
		--dots: repeating-linear-gradient(#b8c5da 0 4px, transparent 4px 10px);
		content: '';
		position: absolute;
		left: calc(var(--rail) - var(--band) / 2);
		width: var(--band);
		background-image: linear-gradient(var(--color-cobalt), var(--color-cobalt)), var(--dots);
		background-repeat: no-repeat;
		background-position: top;
		background-size:
			var(--road, 100% 0%),
			3px 100%;
	}

	.gate.removed:not(.refused)::before,
	.gate.removed:not(.refused)::after {
		z-index: 2;
	}

	.stop::before {
		top: 0;
		bottom: 50%;
	}

	.stop::after {
		top: 50%;
		bottom: 0;
	}

	[data-in='none']::before {
		display: none;
	}

	[data-in='full']::before,
	[data-out='full']::after,
	.reading[data-road='full']::before,
	.road-down[data-road='full'] {
		--road: 100% 100%;
	}

	[data-in='thin']::before,
	[data-out='thin']::after,
	.reading[data-road='thin']::before,
	.road-down[data-road='thin'] {
		--road: 4px 100%;
	}

	.road-down {
		grid-row: 15;
		position: relative;
		height: 22px;
	}

	.mark {
		position: absolute;
		z-index: 1;
		top: 50%;
		left: var(--rail);
		width: 22px;
		height: 22px;
		border: 5px solid var(--color-cobalt);
		border-radius: 50%;
		background: white;
		transform: translate(-50%, -50%);
	}

	.told .mark {
		width: 16px;
		height: 16px;
		border-width: 3px;
	}

	.unreached .mark {
		width: 14px;
		height: 14px;
		border: 2px solid #b8c5da;
	}

	.failed .mark {
		border-color: var(--color-warn);
		border-radius: 4px;
		background: var(--color-warn-wash);
	}

	/* A check is a wall across the road. It opens for what it lets through. */
	.gate .mark {
		display: flex;
		justify-content: space-between;
		width: 42px;
		height: 9px;
		border: 0;
		border-radius: 0;
		background: none;
	}

	.gate .mark::before,
	.gate .mark::after {
		content: '';
		width: 11px;
		background: var(--color-ink);
	}

	.gate.unreached .mark::before,
	.gate.unreached .mark::after {
		width: 50%;
		background: var(--color-line);
	}

	.gate.refused .mark {
		width: 46px;
		height: 16px;
		background: var(--color-bad);
	}

	.gate.refused .mark::before,
	.gate.refused .mark::after {
		display: none;
	}

	/* Taken out: a hole in the wall, with nothing in it to close. */
	.gate.removed:not(.refused) .mark {
		height: 24px;
		border: 1.5px dashed var(--color-warn);
		background: var(--color-warn-wash);
	}

	.gate.removed:not(.refused) .mark::before,
	.gate.removed:not(.refused) .mark::after {
		display: none;
	}

	.label {
		position: relative;
		padding: 5px 8px;
		border-radius: 7px;
		font-weight: 600;
	}

	.stop[aria-disabled='true'] {
		cursor: default;
	}

	.stop:hover:not([aria-disabled='true']) .label {
		background: var(--color-cobalt-wash);
	}

	.stop.unreached .label {
		font-weight: 500;
		color: var(--color-mute);
	}

	.stop.refused .label {
		color: var(--color-bad);
	}

	.stop.failed .label {
		color: var(--color-warn);
	}

	.stop.current .label {
		color: white;
		background: var(--color-ink);
	}

	.swatch {
		display: inline-block;
		width: 11px;
		height: 11px;
		margin-left: 5px;
		border-radius: 2px;
		vertical-align: -1px;
		background: var(--color-change);
		box-shadow: 0 0 0 1px #13224355;
	}

	.tag {
		margin-left: 6px;
		padding: 1px 6px;
		border-radius: 5px;
		font-size: 13px;
		font-weight: 600;
		color: var(--color-warn);
		background: var(--color-warn-wash);
	}

	.reading {
		position: relative;
		z-index: 2;
		grid-column: 1;
		grid-row: calc(var(--open) + 2);
		padding: 10px 24px 22px calc(var(--rail) + 38px);
	}

	.reading::before {
		top: 0;
		bottom: 0;
	}

	h3 {
		font-size: 22px;
		line-height: 1.2;
		letter-spacing: -0.03em;
	}

	.what p {
		max-width: 60ch;
		margin-top: 7px;
		font-size: 16px;
		line-height: 1.48;
	}

	.what .result {
		font-weight: 700;
	}

	.ok {
		color: var(--color-ok);
	}

	.bad {
		color: var(--color-bad);
	}

	.warn {
		color: var(--color-warn);
	}

	.reading-now {
		color: var(--color-cobalt);
	}

	dl {
		display: grid;
		grid-template-columns: max-content minmax(0, 1fr);
		margin-top: 16px;
		font-size: 15px;
		line-height: 1.35;
	}

	dt,
	dd {
		padding: 8px 0;
		border-top: 1px solid var(--color-line);
	}

	dt {
		padding-right: 18px;
		color: var(--color-mute);
	}

	dd {
		font-weight: 600;
	}

	mark {
		padding: 1px 5px;
		margin-left: -5px;
		border-radius: 3px;
		color: inherit;
		background: var(--color-change);
	}

	.why {
		font-size: 14px;
		font-weight: 500;
		color: var(--color-mute);
	}

	.code {
		display: grid;
		grid-template-columns: max-content minmax(0, 1fr);
		padding: 9px 0 0;
		border-top: 1px solid var(--color-line);
		font: 13px/1.6 var(--font-mono);
		letter-spacing: -0.025em;
	}

	.number {
		padding-right: 12px;
		color: #616f86;
	}

	code {
		font: inherit;
		overflow-wrap: anywhere;
	}

	code + .number + code {
		padding-left: 2ch;
	}

	.gone code {
		text-decoration: line-through;
		color: var(--color-mute);
	}

	code.hit {
		color: var(--color-bad);
		background: var(--color-bad-wash);
	}

	.steps {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-top: 18px;
		font-size: 15px;
		color: var(--color-mute);
	}

	.steps button {
		min-height: 44px;
		min-width: 68px;
		padding: 0 14px;
		border-radius: 9px;
		font-weight: 600;
		color: var(--color-ink);
		background: white;
		box-shadow: inset 0 0 0 1px #b8c5da;
	}

	.steps button:hover:not(:disabled) {
		color: var(--color-cobalt);
		background: var(--color-cobalt-wash);
		box-shadow: inset 0 0 0 1px var(--color-cobalt);
	}

	.steps button:disabled {
		color: var(--color-mute);
		background: var(--color-paper);
		box-shadow: inset 0 0 0 1px var(--color-line);
	}

	.steps p {
		margin-left: 6px;
		white-space: nowrap;
	}

	@container (min-width: 600px) and (max-width: 1119.9px) {
		.route {
			grid-template-columns: 320px minmax(0, 1fr);
			grid-template-rows: repeat(13, auto) minmax(22px, 1fr);
		}

		.place {
			grid-row: var(--n) / span var(--span);
		}

		.stop {
			grid-row: var(--n);
		}

		.road-down {
			grid-row: 14;
			height: auto;
		}

		.reading {
			grid-column: 2;
			grid-row: 1 / span 14;
			padding: 14px 28px 28px 20px;
		}

		.reading::before {
			display: none;
		}
	}

	@container (min-width: 1120px) {
		.route {
			--rail: 114px;
			grid-template-columns: repeat(13, minmax(0, 1fr));
			padding: 14px 14px 0;
		}

		.place {
			grid-column: var(--n) / span var(--span);
			grid-row: 1;
			padding: 11px 0;
			text-align: center;
		}

		.entry-point {
			margin: 0 3px;
			padding-left: 15px;
			text-align: left;
		}

		.account,
		.target {
			margin: 38px 3px 10px;
			padding: 9px 12px;
			text-align: left;
		}

		.target {
			padding-inline: 7px;
			margin-right: 11px;
		}

		.stop {
			grid-column: var(--n);
			grid-row: 1;
			display: block;
			height: 240px;
			padding: 160px 2px 0;
			font-size: 14.5px;
			text-align: center;
			white-space: normal;
		}

		.stop::before,
		.stop::after {
			--dots: repeating-linear-gradient(90deg, #b8c5da 0 4px, transparent 4px 10px);
			top: calc(var(--rail) - var(--band) / 2);
			bottom: auto;
			width: 50%;
			height: var(--band);
			background-position: left;
			background-size:
				var(--road, 0% 100%),
				100% 3px;
		}

		.stop::before {
			left: 0;
		}

		.stop::after {
			left: 50%;
		}

		[data-in='thin']::before,
		[data-out='thin']::after {
			--road: 100% 4px;
		}

		/* The last stop's road turns the corner instead of running off the card. */
		.stop:last-child::after {
			display: none;
		}

		.road-down {
			grid-column: 13;
			grid-row: 1 / span 2;
			left: auto;
			width: auto;
			height: auto;
			margin: calc(var(--rail) - 1.5px) 5px 0 50%;
			border: 3px dotted #b8c5da;
			border-width: 3px 3px 0 0;
			border-top-right-radius: 26px;
			background: none;
		}

		.road-down::before {
			--width: var(--band);
			content: '';
			position: absolute;
			inset: calc(-1.5px - var(--width) / 2) calc(-1.5px - var(--width) / 2) 0 0;
			border: solid var(--color-cobalt);
			border-width: var(--width) var(--width) 0 0;
			border-top-right-radius: 30px;
			clip-path: inset(0 0 100% 0);
		}

		.road-down[data-road='thin']::before {
			--width: 4px;
		}

		.road-down:not([data-road='ahead'])::before {
			clip-path: inset(0);
		}

		.mark {
			top: var(--rail);
			left: 50%;
		}

		.gate .mark {
			flex-direction: column;
			width: 12px;
			height: 78px;
		}

		.gate .mark::before,
		.gate .mark::after {
			width: 100%;
			height: 26px;
		}

		.gate.unreached .mark::before,
		.gate.unreached .mark::after {
			width: 100%;
			height: 50%;
		}

		.gate.refused .mark {
			width: 20px;
			height: 88px;
		}

		.gate.removed:not(.refused) .mark {
			width: 28px;
			height: 78px;
		}

		.label {
			display: inline-block;
			padding: 4px 7px;
		}

		.swatch {
			position: absolute;
			top: -4px;
			right: -4px;
		}

		.tag {
			display: block;
			margin: 3px 0 0;
		}

		.reading {
			grid-column: 1 / -1;
			grid-row: 2;
			display: grid;
			grid-template-columns: minmax(0, 1fr) minmax(0, 1.12fr);
			grid-template-rows: auto 1fr;
			gap: 0 56px;
			min-height: 262px;
			margin: 0 -14px;
			padding: 28px calc(100% / 13 + 22px) 30px 30px;
			border-top: 1px solid var(--color-line);
		}

		/* Points up at the stop being read. */
		.reading::before {
			top: -8px;
			bottom: auto;
			left: calc(14px + (100% - 28px) * (var(--at) + 0.5) / 13 - 8px);
			width: 15px;
			height: 15px;
			border: solid var(--color-line);
			border-width: 1px 0 0 1px;
			background: white;
			transform: rotate(45deg);
		}

		.evidence {
			grid-column: 2;
			grid-row: 1 / span 2;
		}

		dl {
			margin-top: 0;
		}

		dt,
		dd {
			padding-block: 9px;
		}

		dl > :nth-child(-n + 2) {
			border-top: 0;
			padding-top: 2px;
		}

		.steps {
			align-self: end;
		}
	}

	@media (prefers-reduced-motion: no-preference) {
		/*
		 * The road reaches a stop in two halves. After the last check the rest of the route
		 * arrives at once, so each later stop waits for the one before it.
		 */
		.stop {
			--wait: calc(max(0, var(--n) - 9) * 0.18s);
		}

		.stop[data-out='full']::after {
			transition: background-size 0.09s linear var(--wait);
		}

		.stop[data-in='full']::before {
			transition: background-size 0.09s linear calc(var(--wait) - 0.09s);
		}

		.stop:nth-child(-n + 9)[data-in='full']::before {
			transition-delay: 0.09s;
		}

		.road-down[data-road='full']::before,
		.road-down[data-road='thin']::before {
			transition: clip-path 0.3s ease-out 0.72s;
		}

		.gate .mark::before,
		.gate .mark::after {
			transition:
				width 0.16s ease-out,
				height 0.16s ease-out;
		}
	}
</style>
