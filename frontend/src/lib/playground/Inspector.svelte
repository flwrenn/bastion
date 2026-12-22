<script lang="ts">
	import { prefersReducedMotion } from 'svelte/motion';
	import { ATTEMPTS, type AttemptId } from './attempts';
	import { CHECKS } from './checks';
	import MessageStrip from './MessageStrip.svelte';
	import type { Field } from './message';
	import OwnerControls from './OwnerControls.svelte';
	import type { Playground } from './playground.svelte';
	import SourceView from './SourceView.svelte';

	let { playground }: { playground: Playground } = $props();

	const shortcuts: AttemptId[] = ['addOne', 'smuggle', 'wrongFunction', 'sendEther'];
	const others = (Object.keys(ATTEMPTS) as AttemptId[]).filter((id) => !shortcuts.includes(id));

	const run = $derived(playground.run);
	const verdict = $derived(playground.verdict);
	const step = $derived(playground.step);
	const removedLines = $derived(playground.removed.map((index) => playground.checks[index]));

	/** The part of the message being read about, by its first byte. It belongs to one operation. */
	let selection = $state.raw<{ start: number; of: number } | null>(null);
	const selected = $derived.by((): Field | null => {
		if (selection?.of !== playground.sent || step !== null) return null;
		const { head, tail, detour } = playground.message;
		return [...head, ...tail, ...detour].find(({ span }) => span[0] === selection?.start) ?? null;
	});

	const line = $derived.by(() => {
		if (selected) return playground.checks[selected.check];
		// After a break-in, the hole it came through says more than the line that let it pass.
		if (step === null && verdict.state === 'breached') {
			return playground.checks[ATTEMPTS[run.attempt].check];
		}
		return playground.line;
	});
	const tone = $derived(selected || step !== null ? 'reading' : verdict.state);

	let heading: HTMLHeadingElement;

	/** These buttons disappear when pressed, which would drop keyboard focus to the page. */
	function press(action: () => void) {
		action();
		heading.focus({ preventScroll: true });
	}

	function attempt(id: AttemptId) {
		playground.try(id);
	}
</script>

<section class="intro">
	<div>
		<h1>This key can only add one.</h1>
		<p>
			You lent an app a temporary key to your Ethereum account. Play the app, and try to make the
			key do anything else.
		</p>
	</div>
	<p class="counter">
		<span>Your counter</span>
		<output class:breached={step === null && verdict.state === 'breached'}
			>{playground.counter}</output
		>
	</p>
</section>

<div class="attempts" role="group" aria-label="What the app tries">
	{#each shortcuts as id (id)}
		<button type="button" aria-pressed={run.attempt === id} onclick={() => attempt(id)}>
			{ATTEMPTS[id].label}
		</button>
	{/each}
	<select
		aria-label="More attempts"
		class:chosen={others.includes(run.attempt)}
		value={others.includes(run.attempt) ? run.attempt : ''}
		onchange={(event) => attempt(event.currentTarget.value as AttemptId)}
	>
		<option value="" disabled>More attempts</option>
		{#each others as id (id)}
			<option value={id}>{ATTEMPTS[id].label}</option>
		{/each}
	</select>
</div>

<div class="stage">
	<div class="message">
		<MessageStrip
			{playground}
			{selected}
			onselect={(field) => {
				playground.skip();
				selection = field && { start: field.span[0], of: playground.sent };
			}}
			onback={() => press(() => (selection = null))}
		/>
	</div>

	<section class="outcome" aria-label="What the account decided">
		<!-- One heading throughout, so it can take the focus of a button that goes away. -->
		<h2 class={step === null ? verdict.state : 'reading'} tabindex="-1" bind:this={heading}>
			{step === null ? verdict.title : CHECKS[step].name}
		</h2>
		{#if step !== null}
			<p class="reason">{CHECKS[step].question}</p>
			<div class="detail">
				<span>Line {playground.checks[step]}</span>
				<button type="button" class="quiet" onclick={() => press(() => playground.skip())}
					>Skip to the result</button
				>
			</div>
		{:else}
			<p class="reason">{verdict.reason}</p>
			<div class="detail">
				<span>
					Line {run.line}. {playground.live ? 'Ran' : 'Recorded'} in {Math.max(
						1,
						Math.round(run.duration)
					)} ms.
				</span>
				{#if !prefersReducedMotion.current}
					<button type="button" class="quiet" onclick={() => press(() => playground.replay())}
						>Replay</button
					>
				{/if}
			</div>
			{#if run.error}
				<p class="network">
					A live network would only say <strong>{run.error}</strong>.
				</p>
			{/if}
			{#if run.refusedAt !== null}
				<button
					type="button"
					class="remove"
					onclick={() => press(() => playground.removeBlockingCheck())}
				>
					Remove this check and try again
				</button>
			{/if}
		{/if}
		{#if playground.removed.length}
			<p class="weakened">
				{playground.removed.length === 1
					? `The check on line ${removedLines[0]} is`
					: `${playground.removed.length} checks are`} out of the contract.
				<button type="button" onclick={() => press(() => playground.restoreChecks())}
					>Put back</button
				>
			</p>
		{/if}
		{#if playground.waiting}
			<p class="weakened" role="status">
				The contracts are still loading. Your click runs as soon as they are here.
			</p>
		{/if}
		{#if playground.status === 'failed'}
			<p class="weakened" role="alert">
				{playground.live
					? 'That did not run. Something failed inside the page.'
					: 'The contracts could not load. This is a run recorded when the page was built.'}
				<button type="button" onclick={() => location.reload()}>Reload the page</button>
			</p>
		{/if}
		<p class="sr-only" role="status">
			{#if step === null}{verdict.title}. {verdict.reason} Line {run.line}.{/if}
		</p>
	</section>

	<div class="source">
		<SourceView source={playground.source} {line} {tone} removed={removedLines} />
	</div>

	<div class="controls">
		<OwnerControls {playground} />
	</div>
</div>

<p class="footnote">
	Everything above runs in this page: the repository’s compiled contracts behind the same EntryPoint
	bytecode as Sepolia. The keys are made here and never leave. No wallet, no network, no fees.
</p>

<style>
	.intro {
		display: flex;
		align-items: flex-end;
		justify-content: space-between;
		gap: 24px;
		margin: clamp(14px, 1.6vw, 28px) 0 22px;
	}

	h1 {
		font-size: clamp(32px, 4.1vw, 60px);
		line-height: 1.05;
		letter-spacing: -0.05em;
	}

	.intro div p {
		max-width: 62ch;
		margin-top: 10px;
		font-size: clamp(16px, 1.35vw, 20px);
		line-height: 1.45;
		color: var(--color-soft);
	}

	.counter {
		flex: none;
		display: flex;
		align-items: baseline;
		gap: 12px;
		font-size: 15px;
		font-weight: 600;
		color: var(--color-mute);
	}

	output {
		font-size: clamp(32px, 4.1vw, 60px);
		font-variant-numeric: proportional-nums;
		font-weight: 700;
		line-height: 1;
		letter-spacing: -0.05em;
		color: var(--color-ink);
	}

	.attempts {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin-bottom: 18px;
	}

	.attempts button,
	select {
		min-height: 44px;
		padding: 0 17px;
		border-radius: 9px;
		font-size: 15px;
		font-weight: 600;
		color: var(--color-ink);
		background-color: white;
		box-shadow: inset 0 0 0 1px #b8c5da;
	}

	:is(.attempts button, select):hover {
		color: var(--color-cobalt);
		background-color: var(--color-cobalt-wash);
		box-shadow: inset 0 0 0 1px var(--color-cobalt);
	}

	.attempts button[aria-pressed='true'],
	select.chosen {
		color: white;
		background-color: var(--color-ink);
		box-shadow: none;
	}

	select {
		appearance: none;
		padding-right: 40px;
		cursor: pointer;
		background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2352627d' stroke-width='2.4' stroke-linecap='round'%3E%3Cpath d='m5 9 7 7 7-7'/%3E%3C/svg%3E");
		background-repeat: no-repeat;
		background-position: right 15px center;
		background-size: 14px;
	}

	option {
		color: var(--color-ink);
		background: white;
	}

	.stage {
		display: grid;
		grid-template:
			'message outcome' auto 'message source' minmax(250px, 1fr) 'controls controls' auto / minmax(
				0,
				1.73fr
			)
			minmax(370px, 1fr);
		overflow: hidden;
		border-radius: 18px;
		background: white;
		box-shadow:
			0 0 0 1px #dce1ed,
			0 6px 26px #00000008;
	}

	.message {
		grid-area: message;
		display: grid;
		min-width: 0;
	}

	.source {
		grid-area: source;
		display: grid;
		min-width: 0;
	}

	.controls {
		grid-area: controls;
	}

	.outcome {
		grid-area: outcome;
		min-width: 0;
		padding: 20px clamp(16px, 2.1vw, 36px) 20px;
	}

	.outcome h2 {
		font-size: clamp(24px, 2vw, 32px);
		line-height: 1.1;
	}

	h2.reading {
		color: var(--color-cobalt);
	}

	h2.allowed {
		color: var(--color-ok);
	}

	h2.blocked,
	h2.breached,
	output.breached {
		color: var(--color-bad);
	}

	h2.failed {
		color: var(--color-warn);
	}

	/* Room for three lines, so the panel does not jump as the checks go by. */
	.reason {
		min-height: 4.35em;
		margin-top: 8px;
		font-size: 16px;
		line-height: 1.45;
	}

	.detail {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		min-height: 36px;
		font-size: 14px;
		color: var(--color-mute);
	}

	.quiet,
	.weakened button {
		min-height: 36px;
		font-weight: 600;
		text-decoration: underline;
		text-underline-offset: 4px;
	}

	:is(.quiet, .weakened button):hover {
		color: var(--color-cobalt);
	}

	.network {
		font-size: 14px;
		color: var(--color-mute);
	}

	.network strong {
		font-weight: 700;
		color: var(--color-ink);
	}

	.remove {
		width: 100%;
		min-height: 46px;
		margin-top: 14px;
		border-radius: 9px;
		font-size: 15px;
		font-weight: 700;
		color: white;
		background: var(--color-bad);
	}

	.remove:hover {
		background: #8a2718;
	}

	h2:focus-visible {
		outline-offset: 4px;
		border-radius: 4px;
	}

	.weakened {
		display: flex;
		min-height: 44px;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 0 12px;
		margin-top: 12px;
		padding: 4px 14px;
		border-radius: 9px;
		font-size: 14px;
		color: var(--color-warn);
		background: var(--color-warn-wash);
	}

	.footnote {
		max-width: 86ch;
		margin-top: 16px;
		font-size: 14px;
		line-height: 1.5;
		color: var(--color-mute);
	}

	@media (max-width: 965px) {
		.stage {
			grid-template:
				'outcome' auto
				'message' auto
				'source' 330px
				'controls' auto / minmax(0, 1fr);
		}

		.reason {
			min-height: 2.9em;
		}
	}

	@media (max-width: 640px) {
		.intro {
			align-items: flex-start;
			flex-direction: column;
			gap: 12px;
		}

		.attempts {
			display: grid;
			grid-template-columns: 1fr 1fr;
		}

		.attempts button,
		select {
			width: 100%;
			padding-left: 10px;
			padding-right: 10px;
		}

		select {
			grid-column: span 2;
			text-align: center;
		}

		.reason {
			min-height: 4.35em;
		}
	}
</style>
