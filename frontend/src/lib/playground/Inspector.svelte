<script lang="ts">
	import { prefersReducedMotion } from 'svelte/motion';
	import { ATTEMPT_IDS, ATTEMPTS, labelOf, showCount, type KnownAttempt } from './attempts';
	import { CHECKS } from './checks';
	import CopyLink from './CopyLink.svelte';
	import MessageStrip from './MessageStrip.svelte';
	import type { Field } from './message';
	import OwnerControls from './OwnerControls.svelte';
	import type { Playground } from './playground.svelte';
	import SourceView from './SourceView.svelte';

	let { playground }: { playground: Playground } = $props();

	const shortcuts: KnownAttempt[] = ['addOne', 'wrongFunction', 'smuggle', 'sendEther'];
	const others = ATTEMPT_IDS.filter((id) => !shortcuts.includes(id));

	const run = $derived(playground.run);
	const verdict = $derived(playground.verdict);
	const step = $derived(playground.step);
	const writing = $derived(playground.draft !== null);
	/** The ready-made attempt on show, if it is one. */
	const chosen = $derived(writing || run.attempt === 'custom' ? null : run.attempt);
	/** True while the page still shows the run it opened with. */
	const fresh = $derived(playground.sent === 0 && !writing);
	/** Points a newcomer at the attack that is easiest to follow. */
	const suggested = $derived(fresh ? 'wrongFunction' : null);
	const STEPS = [
		'Try an attack',
		'See the line of code that stops it',
		'Take that line out and try again'
	];
	const stage = $derived.by(() => {
		if (writing || playground.sent === 0) return 0;
		if (step !== null || verdict.state === 'blocked') return 1;
		return verdict.state === 'allowed' ? 0 : 2;
	});
	const removedLines = $derived(playground.removed.map((index) => playground.checks[index]));

	/** The part of the message being read about. It belongs to one operation. */
	let selection = $state.raw<{ id: string; of: number } | null>(null);
	const selected = $derived.by((): Field | null => {
		if (selection?.of !== playground.sent || step !== null) return null;
		const { head, tail, detour } = playground.draftMessage ?? playground.message;
		return [...head, ...tail, ...detour].find(({ id }) => id === selection?.id) ?? null;
	});

	const line = $derived.by(() => {
		if (selected) return playground.checks[selected.check];
		// After a break-in, the hole it came through says more than the line that let it pass.
		if (step === null && verdict.state === 'breached' && run.hole !== null) {
			return playground.checks[run.hole];
		}
		return playground.line;
	});
	const tone = $derived(selected || writing || step !== null ? 'reading' : verdict.state);

	let heading: HTMLHeadingElement;

	/** These buttons disappear when pressed, which would drop keyboard focus to the page. */
	function press(action: () => void) {
		action();
		heading.focus({ preventScroll: true });
	}

	const send = () => press(() => playground.sendDraft());
</script>

<section class="intro">
	<div>
		<h1>Lend an app a key that can do one thing.</h1>
		<p>
			An app with full access to your crypto wallet can empty it. Bastion is a wallet that lends the
			app a limited key instead. This one may add one to a counter, and nothing else.
		</p>
		<p class="challenge">
			You are a dishonest app. Try to make the key do more. The wallet’s real code runs in this page
			and decides.
		</p>
	</div>
	<p class="counter">
		<span>Your counter</span>
		<output
			class:breached={step === null &&
				verdict.state === 'breached' &&
				run.counter !== run.counterBefore}>{showCount(playground.counter)}</output
		>
	</p>
</section>

<ol class="steps" aria-label="How to play">
	{#each STEPS as text, i (i)}
		<li aria-current={stage === i ? 'step' : undefined}>{text}</li>
	{/each}
</ol>

<div class="attempts" class:fresh role="group" aria-label="What the app tries">
	{#each shortcuts as id (id)}
		<button
			type="button"
			class:suggested={suggested === id}
			aria-pressed={chosen === id}
			onclick={() => playground.try(id)}
		>
			{ATTEMPTS[id].label}
			{#if suggested === id}<span class="start">Start here</span>{/if}
		</button>
	{/each}
	<select
		aria-label="More attempts"
		class:chosen={chosen && others.includes(chosen)}
		value={chosen && others.includes(chosen) ? chosen : ''}
		onchange={(event) => playground.try(event.currentTarget.value as KnownAttempt)}
	>
		<option value="" disabled>More attempts</option>
		{#each others as id (id)}
			<option value={id}>{ATTEMPTS[id].label}</option>
		{/each}
	</select>
	<button
		type="button"
		class="own"
		aria-pressed={writing || run.attempt === 'custom'}
		onclick={() => playground.edit()}
	>
		Write your own attack
	</button>
</div>

<div class="stage">
	<div class="message">
		<MessageStrip
			{playground}
			{selected}
			onselect={(field) => {
				playground.skip();
				selection = field && { id: field.id, of: playground.sent };
			}}
			onback={() => press(() => (selection = null))}
			onsend={send}
		/>
	</div>

	<section class="outcome" aria-label="What the account decided">
		<!-- One heading throughout, so it can take the focus of a button that goes away. -->
		<h2
			class={step === null && !writing ? verdict.state : 'reading'}
			tabindex="-1"
			bind:this={heading}
		>
			{writing ? 'Write your own attack' : step === null ? verdict.title : CHECKS[step].name}
		</h2>
		{#if playground.draft}
			<p class="reason">
				Type over any byte, or select a part and pick a value for it. Can you make this key do
				anything but add one?
			</p>
			<div class="detail">
				<span>Starting from “{labelOf(playground.draft.from)}”</span>
				<button type="button" class="quiet" onclick={() => press(() => playground.discardDraft())}
					>Discard</button
				>
			</div>
			<p class="network">
				The repository’s fuzz tests throw random messages at these checks. The key has never done
				anything else.
			</p>
			<button type="button" class="send" onclick={send}>Send it</button>
		{:else if step !== null}
			<p class="reason">{CHECKS[step].question}</p>
			<div class="detail">
				<span>Line {playground.checks[step]}</span>
				<button type="button" class="quiet" onclick={() => press(() => playground.skip())}
					>Skip to the result</button
				>
			</div>
		{:else}
			<p class="reason">
				{fresh
					? 'To show what the key is for, the page had the app add one to your counter. Now try something the key is not for.'
					: verdict.reason}
			</p>
			<div class="detail">
				<span>
					Line {run.line}. {playground.live ? 'Ran' : 'Recorded'} in {Math.max(
						1,
						Math.round(run.duration)
					)} ms.
				</span>
				<span class="again">
					{#if !prefersReducedMotion.current}
						<button type="button" class="quiet" onclick={() => press(() => playground.replay())}
							>Replay</button
						>
					{/if}
					{#if playground.live && playground.link}
						{#key playground.link}<CopyLink link={playground.link} />{/key}
					{/if}
				</span>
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
			{#if run.damage}
				<p class="weakened">The page has undone this, so you can keep trying.</p>
			{/if}
		{/if}
		{#if playground.removed.length}
			<p class="weakened">
				{playground.removed.length === 1
					? `The check on line ${removedLines[0]} is`
					: `${playground.removed.length} checks are`} out of the contract.
				{#if !writing}
					<button type="button" onclick={() => press(() => playground.restoreChecks())}
						>Put back</button
					>
				{/if}
			</p>
		{/if}
		{#if playground.waiting}
			<p class="weakened" role="status">
				The contracts are still loading. This runs as soon as they are here.
			</p>
		{/if}
		{#if playground.badLink}
			<p class="weakened" role="alert">
				That link does not hold a whole message. It may have been cut short.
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
			{#if step === null && !writing}{verdict.title}. {verdict.reason} Line {run.line}.{/if}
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

	.intro div .challenge {
		max-width: none;
		margin-top: 6px;
		font-weight: 600;
		color: var(--color-ink);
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

	.steps {
		display: flex;
		flex-wrap: wrap;
		gap: 6px 28px;
		margin-bottom: 14px;
		font-size: 15px;
		font-weight: 500;
		color: var(--color-mute);
		counter-reset: step;
	}

	.steps li {
		display: flex;
		align-items: center;
		gap: 8px;
		counter-increment: step;
	}

	.steps li::before {
		content: counter(step);
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: 50%;
		font-size: 13px;
		font-weight: 700;
		box-shadow: inset 0 0 0 1.5px #b8c5da;
	}

	.steps [aria-current] {
		font-weight: 700;
		color: var(--color-ink);
	}

	.steps [aria-current]::before {
		color: white;
		background: var(--color-cobalt);
		box-shadow: none;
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

	/* The recorded run is on show, but the first thing to press is another button. */
	.attempts.fresh button[aria-pressed='true'] {
		color: var(--color-ink);
		background-color: #dde4f3;
	}

	.attempts .suggested {
		color: white;
		background-color: var(--color-cobalt);
		box-shadow: none;
	}

	.attempts .suggested:hover {
		color: white;
		background-color: var(--color-cobalt-deep);
		box-shadow: none;
	}

	.start {
		margin-left: 8px;
		padding: 2px 8px;
		border-radius: 99px;
		font-size: 13px;
		white-space: nowrap;
		color: var(--color-cobalt);
		background: white;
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

	.again {
		display: flex;
		flex-wrap: wrap;
		gap: 0 16px;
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

	.remove,
	.send {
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

	.send {
		background: var(--color-cobalt);
	}

	.send:hover {
		background: var(--color-cobalt-deep);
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

		/* No room beside the label, so it sits on the edge of the button. */
		.suggested {
			position: relative;
		}

		.start {
			position: absolute;
			top: -11px;
			right: 10px;
			margin: 0;
			box-shadow: 0 0 0 1.5px var(--color-cobalt);
		}

		select,
		.own {
			grid-column: span 2;
			text-align: center;
		}

		.reason {
			min-height: 4.35em;
		}
	}
</style>
