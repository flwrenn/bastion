import { describe, expect, it, vi } from 'vitest';
import { ATTEMPT_IDS, ATTEMPTS, describe as describeRun, type KnownAttempt } from './attempts';
import { readMessage } from './message';
import { Playground } from './playground.svelte';
import { validationSource, World } from './world';

/** Send an attempt, taking out whichever check refuses it, until none does. */
async function removeUntilThrough(world: World, attempt: KnownAttempt) {
	const removed: number[] = [];
	for (;;) {
		const run = await world.attempt(attempt);
		if (run.refusedAt === null) return { run, removed };
		removed.push(run.refusedAt);
		await world.chain.removeChecks(removed.map((index) => world.chain.checks[index]));
	}
}

describe('what the page says matches what the contracts do', () => {
	/** Checks to remove, in order, before the attempt gets in, and what happens then. */
	const expected: Record<KnownAttempt, { stoppedBy: number[]; then: string; counter: number }> = {
		addOne: { stoppedBy: [], then: 'executed', counter: 1 },
		smuggle: { stoppedBy: [4], then: 'executed', counter: 999 },
		wrongFunction: { stoppedBy: [6], then: 'executed', counter: 999 },
		sendEther: { stoppedBy: [3], then: 'reverted', counter: 0 },
		wrongContract: { stoppedBy: [2, 6], then: 'executed', counter: 0 },
		batch: { stoppedBy: [1, 2, 3, 4, 5, 6], then: 'executed', counter: 1 },
		registerKey: { stoppedBy: [1, 2, 3, 4, 5, 6], then: 'executed', counter: 0 },
		emptyCall: { stoppedBy: [5], then: 'reverted', counter: 0 },
		dirtyAddress: { stoppedBy: [2], then: 'reverted', counter: 0 },
		stranger: { stoppedBy: [0, 2, 6], then: 'executed', counter: 1 }
	};

	it.each(ATTEMPT_IDS)('%s', async (attempt) => {
		const { stoppedBy, then, counter } = expected[attempt];
		const { run, removed } = await removeUntilThrough(await World.create(), attempt);
		expect(removed).toEqual(stoppedBy);
		if (stoppedBy.length) expect(ATTEMPTS[attempt].check).toBe(stoppedBy[0]);
		expect(run.outcome).toBe(then);
		expect(run.counter).toBe(counter);
		expect(describeRun(run).reason).toBe(ATTEMPTS[attempt].through);
	});

	it.each([
		['revoked', (world: World) => world.revokeKey(), 'The owner revoked this key'],
		['replaced', (world: World) => world.changeOwner(), 'The account has a new owner'],
		[
			'expired',
			async (world: World) => world.chain.advanceTime(world.keyTimeLeft + 60),
			'the time had passed'
		]
	] as const)(
		'a key that is %s stops working until the owner issues another',
		async (status, act, reason) => {
			const world = await World.create();
			await act(world);
			expect(world.keyStatus).toBe(status);
			const run = await world.attempt('addOne');
			expect(describeRun(run)).toMatchObject({
				state: 'blocked',
				reason: expect.stringContaining(reason)
			});

			await world.issueKey();
			expect(world.keyStatus).toBe('active');
			expect((await world.attempt('addOne')).outcome).toBe('executed');
		}
	);

	it('points at a line of the source it shows', async () => {
		const { firstLine, lines } = validationSource();
		const run = await (await World.create()).attempt('smuggle');
		expect(lines[run.line - firstLine].trim()).toBe('return SIG_VALIDATION_FAILED;');
		expect(lines[run.line - firstLine - 1]).toContain('!= 0x60');
	});
});

it('calls the allowed call a break-in when only missing checks let the key in', async () => {
	const world = await World.create();
	await world.revokeKey();
	const { run } = await removeUntilThrough(world, 'addOne');
	expect(run.outcome).toBe('executed');
	expect(describeRun(run)).toMatchObject({ state: 'breached' });
	expect(describeRun(run).reason).toContain('should no longer work');
});

it('blames the clock only when the EntryPoint did', () => {
	const refused = {
		attempt: 'addOne',
		outcome: 'refused-by-entry-point',
		refusedAt: null,
		hole: null,
		damage: null,
		counterBefore: 0,
		counter: 0
	} as const;
	const reason = (error: string) => describeRun({ ...refused, key: 'active', error }).reason;
	expect(reason('AA22 expired or not due')).toContain('the time had passed');
	expect(reason('AA25 invalid account nonce')).toContain('AA25 invalid account nonce');
	expect(reason('AA25 invalid account nonce')).not.toContain('time');
});

describe('clicks made before the contracts have loaded', () => {
	async function open(beforeLoading = () => {}) {
		const world = await World.create();
		const playground = new Playground({
			run: await world.attempt('addOne'),
			allowedCall: world.allowedCall,
			contracts: world.chain.contracts,
			checks: world.chain.checks,
			source: validationSource()
		});
		beforeLoading();
		return { playground, loading: playground.start() };
	}

	it('revokes once when revoked twice', async () => {
		const { playground, loading } = await open();
		const clicks = [playground.revokeKey(), playground.revokeKey()];
		expect(playground.waiting).toBe(true);
		await Promise.all([loading, ...clicks]);
		expect(playground).toMatchObject({ keyStatus: 'revoked', status: 'ready', waiting: false });
		expect(playground.run.outcome).toBe('refused-by-account');
		playground.destroy();
	});

	it('runs an owner action whole, so the last click is the one shown', async () => {
		const { playground, loading } = await open();
		await Promise.all([loading, playground.revokeKey(), playground.try('smuggle')]);
		expect(playground.run).toMatchObject({ attempt: 'smuggle', key: 'revoked' });
		playground.destroy();
	});

	it('keeps the counter on show when the contracts load only at the second try', async () => {
		vi.spyOn(console, 'error').mockImplementationOnce(() => {});
		const { playground, loading } = await open(() =>
			vi.spyOn(World, 'create').mockRejectedValueOnce(new Error('offline'))
		);
		await loading;
		expect(playground).toMatchObject({ status: 'failed', counter: 1 });
		await playground.try('smuggle');
		expect(playground.run).toMatchObject({ outcome: 'refused-by-account', counter: 1 });
		playground.destroy();
	});

	it('removes one check for two clicks', async () => {
		const { playground, loading } = await open();
		await Promise.all([loading, playground.try('batch')]);
		await Promise.all([playground.removeBlockingCheck(), playground.removeBlockingCheck()]);
		expect(playground.removed).toEqual([1]);
		playground.destroy();
	});
});

describe('readMessage', () => {
	const read = async (attempt: KnownAttempt) => {
		const world = await World.create();
		return readMessage(await world.attempt(attempt), world.allowedCall, world.chain.contracts);
	};
	const readings = (fields: { reading: string }[]) => fields.map((field) => field.reading);

	it('reads the allowed call, with nothing changed', async () => {
		const message = await read('addOne');
		expect(readings(message.head)).toEqual(['Run a call', 'Counter', 'No ETH']);
		expect(readings(message.tail)).toEqual(['Go to 100', 'Read 4 bytes', 'Add one']);
		expect(message.detour).toEqual([]);
		expect(message.changed).not.toContain(true);
	});

	it('shows a smuggled call both where a check looks and where Solidity reads', async () => {
		const message = await read('smuggle');
		expect(readings(message.tail)).toEqual(['Go to 164', '4 bytes here', 'Add one (decoy)']);
		expect(readings(message.detour)).toEqual(['Read 36 bytes', 'Set to 999']);
		// One byte of the original moves the offset. The rest is appended.
		expect(message.changed.slice(0, 164).filter(Boolean)).toHaveLength(1);
		expect(message.changed.slice(164).every(Boolean)).toBe(true);
	});

	it.each([
		['wrongFunction', 'Set to 999'],
		['sendEther', '1 wei'],
		['wrongContract', 'Token faucet'],
		['emptyCall', 'Add one, left out'],
		['dirtyAddress', 'Counter, plus a stray byte']
	] as const)('%s says “%s”', async (attempt, reading) => {
		const { head, tail } = await read(attempt);
		expect(readings([...head, ...tail])).toContain(reading);
	});

	it('stops after the function when the message is not a single call', async () => {
		const message = await read('batch');
		expect(readings(message.head)).toEqual(['Run a batch']);
		expect(message.tail).toEqual([]);
	});
});
