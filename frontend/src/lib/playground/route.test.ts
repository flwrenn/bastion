import { describe, expect, it } from 'vitest';
import { describe as describeRun, type KnownAttempt } from './attempts';
import { readMessage } from './message';
import { openingStop, readsChange, readStop, routeOf, stateAt, STOPS } from './route';
import { World, type Run } from './world';

/** What the visitor sees along the route of a real run. */
function walk(world: World, run: Run) {
	const message = readMessage(run, world.allowedCall, world.chain.contracts);
	const route = routeOf(run);
	const stops = STOPS.map((stop, i) => ({ label: stop.label, state: stateAt(route, i) }));
	return {
		labels: (state: string) => stops.filter((stop) => stop.state === state).map((s) => s.label),
		last: STOPS[route.last].label,
		changed: STOPS.filter((stop) => readsChange(stop, message)).map((stop) => stop.label),
		read: (label: string) => {
			const stop = STOPS.find((candidate) => candidate.label === label)!;
			const reading = readStop(stop, { run, message, checks: world.chain.checks });
			return {
				...reading,
				facts: Object.fromEntries(reading.facts.map((fact) => [fact.label, fact.value]))
			};
		}
	};
}

const send = async (attempt: KnownAttempt, prepare?: (world: World) => unknown) => {
	const world = await World.create();
	await prepare?.(world);
	return walk(world, await world.attempt(attempt));
};

const withoutChecks =
	(...checks: number[]) =>
	(world: World) =>
		world.chain.removeChecks(checks.map((check) => world.chain.checks[check]));

describe('the route of an operation', () => {
	it('runs from the signature to the history when it is allowed', async () => {
		const { labels, read, changed } = await send('addOne');
		expect(labels('passed')).toEqual(STOPS.map((stop) => stop.label));
		expect(changed).toEqual([]);
		expect(read('Call runs').facts).toMatchObject({ Contract: 'Counter', 'Your counter now': '1' });
		expect(read('In a block').facts.Block).toBe('3');
	});

	it.each([
		['smuggle', 'Honest layout', 'Go to 164', 'Go to 100'],
		['wrongFunction', 'Right function', 'Set to 999', 'Add one'],
		['wrongContract', 'Right contract', 'Token faucet', 'Counter'],
		['sendEther', 'No ETH', '1 wei', 'No ETH'],
		['stranger', 'Known key', 'A key the owner never registered', 'A key the owner registered']
	] as const)('ends where the account refuses “%s”', async (attempt, label, finds, wants) => {
		const { labels, last, read } = await send(attempt);
		expect(labels('refused')).toEqual([label]);
		expect(last).toBe(label);
		expect(read(label).facts).toMatchObject({
			Finds: finds,
			Wants: wants,
			'Network says': 'AA24 signature error'
		});
	});

	it('ends at the time window when the key has expired', async () => {
		const { labels, read } = await send('addOne', (world) =>
			world.chain.advanceTime(world.keyTimeLeft + 60)
		);
		expect(labels('refused')).toEqual(['Still in time']);
		expect(read('Still in time').facts).toMatchObject({
			Finds: 'The time has passed',
			'Network says': 'AA22 expired or not due'
		});
	});

	it('ends at the contract when the call fails, though a block and the history hold it', async () => {
		const { labels, last, read } = await send('sendEther', withoutChecks(3));
		expect(labels('failed')).toEqual(['Call runs']);
		expect(labels('told')).toEqual(['In a block', 'In the history']);
		expect(last).toBe('In the history');
		expect(read('In a block').facts['Marked as']).toBe('Failed');
	});

	it.each([
		['smuggle', [], 'Honest layout'],
		['smuggle', [4], 'Honest layout'],
		['sendEther', [3], 'Call runs'],
		['smuggle', [4, 6], 'Honest layout'],
		['wrongContract', [2, 6], 'Right contract'],
		['addOne', [], 'Signed'],
		['addOne', [4], 'Signed']
	] as const)('opens “%s” without checks %j at “%s”', async (attempt, removed, label) => {
		const world = await World.create();
		await withoutChecks(...removed)(world);
		const run = await world.attempt(attempt);
		expect(STOPS[openingStop(run)].label).toBe(label);
	});

	it('marks the stops that read what the app changed', async () => {
		expect((await send('smuggle')).changed).toEqual(['Honest layout']);
		expect((await send('wrongContract')).changed).toEqual(['Right contract', 'Right function']);
	});

	it.each([
		['addOne', [0], 'Another check caught it. ', 'target'],
		['addOne', [0, 2], 'Another check caught it. ', 'function'],
		['wrongContract', [0], '', 'target'],
		['wrongFunction', [0, 2], '', 'function']
	] as const)(
		'blames the missing entry, not the bytes, when a revoked key sends “%s” without checks %j',
		async (attempt, removed, prefix, missing) => {
			const world = await World.create();
			await world.revokeKey();
			await withoutChecks(...removed)(world);
			const { reason } = describeRun(await world.attempt(attempt));
			expect(reason).toBe(
				`${prefix}The account has nothing on record for this key, so the ${missing} does not match.`
			);
		}
	);

	it('claims no limits for a key the account has nothing on record for', async () => {
		const { read } = await send('stranger', withoutChecks(0, 2, 6));
		expect(read('Right contract').facts.Wants).toBe('Nothing is on record for this key');
		expect(read('Right contract').text).toContain('no entry for this key');
		expect(read('Still in time').facts.Finds).toBe('No limit, as none is on record');
	});
});
