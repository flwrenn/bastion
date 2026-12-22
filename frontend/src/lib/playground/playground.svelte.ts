import { prefersReducedMotion } from 'svelte/motion';
import { describe, type AttemptId, type KeyStatus } from './attempts';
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

	message = $derived.by(() => readMessage(this.run, this.allowedCall, this.contracts));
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

	try(attempt: AttemptId): Promise<void> {
		return this.#visit((world) => this.#send(world, attempt));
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
			await this.#send(world, run.attempt);
		});
	}

	restoreChecks(): Promise<void> {
		return this.#visit(async (world) => {
			await this.#setRemoved(world, []);
			await this.#send(world, this.run.attempt);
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

	/** Owner actions are followed by the allowed call, which shows what they changed. */
	#asOwner(action: (world: World) => Promise<void>): Promise<void> {
		return this.#visit(async (world) => {
			await action(world);
			await this.#send(world, 'addOne');
		});
	}

	async #send(world: World, attempt: AttemptId): Promise<void> {
		this.run = await world.attempt(attempt);
		this.sent += 1;
		this.replay();
	}

	async #setRemoved(world: World, removed: number[]): Promise<void> {
		await world.chain.removeChecks(removed.map((index) => this.checks[index]));
		this.removed = removed;
	}

	/** Something the visitor did, as opposed to the page loading. */
	#visit(action: (world: World) => Promise<void>): Promise<void> {
		this.waiting = !this.live;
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
		// Only a chain that never started is thrown away. A failed action leaves it as it was.
		this.#world.catch(() => (this.#world = null));
		return this.#world;
	}
}
