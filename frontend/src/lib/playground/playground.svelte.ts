import { prefersReducedMotion } from 'svelte/motion';
import type { Hex } from 'viem';
import { describe, type AttemptId, type KeyStatus, type KnownAttempt } from './attempts';
import { grow, overwrite } from './draft';
import { isLink, readLink, toLink } from './link';
import { readMessage } from './message';
import type { Run, World } from './world';

/** Produced once at build time by a real run, so the first paint needs no script. */
export type FirstRun = {
	run: Run;
	allowedCall: `0x${string}`;
	contracts: { counter: `0x${string}`; faucetToken: `0x${string}` };
	/** Line of each check, in the order of `CHECKS`. */
	checks: number[];
	source: { firstLine: number; lines: string[] };
};

const FIRST_STEP_MS = 270;
const STEP_MS = 340;

/**
 * State of the playground. A run executes at once; `step` then walks through the
 * checks the contract really made, so a reader can follow a run that took milliseconds.
 */
export class Playground {
	readonly allowedCall: `0x${string}`;
	readonly contracts: FirstRun['contracts'];
	readonly checks: number[];
	readonly source: FirstRun['source'];

	run = $state.raw() as Run;
	/** Counts what the visitor sent, so a view can tell a new operation from a refresh. */
	sent = $state(0);
	/** False while the page still shows the run recorded when it was built. */
	live = $state(false);
	/** True when a click is waiting for the contracts to load. */
	waiting = $state(false);
	/** Index of the check being replayed, or null once the result is shown. */
	step = $state<number | null>(null);
	/** The account's counter as of the last result shown, so a replay never gives the ending away. */
	counter = $state(0);
	keyStatus = $state<KeyStatus>('active');
	keyTimeLeft = $state(60 * 60);
	/** Indexes of the checks taken out of the contract. */
	removed = $state.raw<number[]>([]);
	/** `idle` until the contracts are loaded into the page. */
	status = $state<'idle' | 'ready' | 'busy' | 'failed'>('idle');

	/** The message being written and the attempt it began as, or null when none is. */
	draft = $state.raw<{ bytes: string[]; from: AttemptId } | null>(null);
	/** True after opening a link that does not hold a whole message. */
	badLink = $state(false);

	message = $derived.by(() => readMessage(this.run, this.allowedCall, this.contracts));
	/** What the draft would say, were it sent now. */
	draftMessage = $derived.by(() => {
		if (!this.draft) return null;
		const callData = `0x${this.draft.bytes.join('')}` as const;
		const run = { attempt: 'custom', key: this.keyStatus, callData } as const;
		return readMessage(run, this.allowedCall, this.contracts);
	});
	verdict = $derived(describe(this.run));

	#world: Promise<World> | null = null;
	#queue: Promise<void> = Promise.resolve();
	#destroyed = false;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(first: FirstRun) {
		this.allowedCall = first.allowedCall;
		this.contracts = first.contracts;
		this.checks = first.checks;
		this.source = first.source;
		this.run = first.run;
		this.counter = first.run.counter;
	}

	/** Line to highlight: the check being replayed, or the one that settled the run. */
	get line(): number {
		return this.step === null ? this.run.line : this.checks[this.step];
	}

	/** Load the contracts and repeat the first run live, so the page's state is its own. */
	start(): Promise<void> {
		return this.#act(async () => {});
	}

	try(attempt: KnownAttempt): Promise<void> {
		return this.#visit((world) => this.#send(world, attempt));
	}

	/** Start writing a message from the one on show. */
	edit(): void {
		this.skip();
		this.draft ??= { bytes: this.message.bytes, from: this.run.attempt };
	}

	/** Overwrite bytes of the draft from a position on. */
	write(at: number, hex: Hex): void {
		if (this.draft) this.draft = { ...this.draft, bytes: overwrite(this.draft.bytes, at, hex) };
	}

	/** Make room at the end of the draft. */
	growDraft(): void {
		if (this.draft) this.draft = { ...this.draft, bytes: grow(this.draft.bytes) };
	}

	discardDraft(): void {
		this.draft = null;
	}

	sendDraft(): Promise<void> {
		const callData = `0x${(this.draft ?? this.message).bytes.join('')}` as const;
		return this.#visit((world) =>
			this.#send(world, { attempt: world.identify(callData), callData })
		);
	}

	/** Send what a link holds. An address without one changes nothing. */
	async open(hash: string): Promise<void> {
		if (!isLink(hash)) return;
		const shared = readLink(hash);
		if (!shared) {
			this.badLink = true;
			return;
		}
		const { callData, removed } = shared;
		await this.#visit(async (world) => {
			// The link was made with a working key, and shows something else without one.
			if (world.keyStatus !== 'active') await world.issueKey();
			await this.#setRemoved(world, removed);
			await this.#send(world, { attempt: world.identify(callData), callData });
		});
	}

	/**
	 * The end of an address that repeats this run, or null when it could not: a link holds
	 * the message, and not what the owner has done to the key since.
	 */
	get link(): string | null {
		const { attempt, key, callData } = this.run;
		if (attempt === 'stranger' || key !== 'active') return null;
		return toLink({ callData, removed: this.removed });
	}

	replay(): void {
		clearTimeout(this.#timer);
		if (prefersReducedMotion.current || this.#destroyed) return this.skip();
		const advance = (step: number) => {
			if (step >= this.run.checksRun) return this.skip();
			this.step = step;
			this.#timer = setTimeout(() => advance(step + 1), step === 0 ? FIRST_STEP_MS : STEP_MS);
		};
		advance(0);
	}

	/** Show the result now. */
	skip(): void {
		clearTimeout(this.#timer);
		this.step = null;
		this.counter = this.run.counter;
	}

	/** Take the check that stopped this run out of the contract, and run it again. */
	removeBlockingCheck(): Promise<void> {
		const { run } = this;
		return this.#visit(async (world) => {
			// A second click must not remove the next check too.
			if (run !== this.run || run.refusedAt === null) return;
			await this.#setRemoved(world, [...this.removed, run.refusedAt]);
			await this.#send(world, run);
		});
	}

	restoreChecks(): Promise<void> {
		return this.#visit(async (world) => {
			await this.#setRemoved(world, []);
			await this.#send(world, this.run);
		});
	}

	revokeKey = () => this.#asOwner((world) => world.revokeKey());
	changeOwner = () => this.#asOwner((world) => world.changeOwner());
	issueKey = () => this.#asOwner((world) => world.issueKey());
	skipAhead = () => this.#asOwner(async (world) => world.chain.advanceTime(world.keyTimeLeft + 60));

	/** Stop the replay timer when the page goes away. */
	destroy(): void {
		this.#destroyed = true;
		clearTimeout(this.#timer);
	}

	/**
	 * Owner actions are followed by the allowed call, which shows what they changed. A
	 * message being written stays, to be tried against the key as it then is.
	 */
	#asOwner(action: (world: World) => Promise<void>): Promise<void> {
		return this.#visit(async (world) => {
			await action(world);
			await this.#send(world, 'addOne');
		}, this.draft);
	}

	async #send(world: World, message: Parameters<World['attempt']>[0]): Promise<void> {
		this.run = await world.attempt(message);
		this.sent += 1;
		if (this.draft) this.skip();
		else this.replay();
	}

	async #setRemoved(world: World, removed: number[]): Promise<void> {
		await world.chain.removeChecks(removed.map((index) => this.checks[index]));
		this.removed = removed;
	}

	/** Something the visitor did, as opposed to the page loading. */
	#visit(
		action: (world: World) => Promise<void>,
		draft: Playground['draft'] = null
	): Promise<void> {
		this.waiting = !this.live;
		this.draft = draft;
		this.badLink = false;
		return this.#act(action);
	}

	/**
	 * Actions run one after another, each as a whole, so a click made while the contracts
	 * load still counts and never lands in the middle of another.
	 */
	#act(action: (world: World) => Promise<void>): Promise<void> {
		this.#queue = this.#queue.then(async () => {
			this.status = 'busy';
			try {
				const world = await this.#load();
				await action(world);
				this.live = true;
				this.keyStatus = world.keyStatus;
				this.keyTimeLeft = world.keyTimeLeft;
				this.status = 'ready';
			} catch (error) {
				console.error('The in-browser chain failed', error);
				// It may have stopped half way, so the next action gets a new one.
				this.#world = null;
				this.removed = [];
				this.keyStatus = 'active';
				this.status = 'failed';
			} finally {
				this.waiting = false;
			}
		});
		return this.#queue;
	}

	#load(): Promise<World> {
		this.#world ??= import('./world').then(async ({ World }) => {
			const world = await World.create();
			this.run = await world.attempt('addOne');
			this.skip();
			return world;
		});
		return this.#world;
	}
}
