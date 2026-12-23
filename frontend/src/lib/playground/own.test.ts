import { concat, pad, toFunctionSelector, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { attacks, INCREMENT } from '$lib/chain/attacks';
import { describe as describeRun } from './attempts';
import { grow, MAX_BYTES, overwrite } from './draft';
import { isLink, readLink, toLink } from './link';
import { readMessage, split } from './message';
import { Playground } from './playground.svelte';
import { readStop, routeOf, STOPS } from './route';
import { belongings, own, without } from './testing';
import { validationSource, World, type Run } from './world';

const HAND_OVER = toFunctionSelector('transferOwnership(address)');
const join = (bytes: string[]) => `0x${bytes.join('')}` as Hex;
const write = (message: Hex, at: number, hex: Hex) => join(overwrite(split(message), at, hex));

/** Hundreds of operations take seconds, and longer while other checks share the machine. */
const SWEEP = { timeout: 60_000 };

/** Everything the page would say about a run, as one text. */
function pageText(world: World, run: Run): string {
	const message = readMessage(run, world.allowedCall, world.chain.contracts);
	const fields = [...message.head, ...message.tail, ...message.detour];
	const stops = STOPS.slice(0, routeOf(run).last + 1);
	return JSON.stringify([
		describeRun(run),
		fields.map(({ reading, note }) => [reading, note]),
		stops.map((stop) => readStop(stop, { run, message, checks: world.chain.checks }))
	]);
}

/** Messages near the ready-made ones, from a fixed seed: where mistakes would hide. */
function* messagesNear(world: World, count: number, seed: number) {
	const random = (below: number) => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) % below;
	};
	const { contracts } = world.chain;
	const starts = [world.allowedCall, ...Object.values(attacks).map((build) => build(contracts))];
	const numbers: Hex[] = ['0x00', '0x01', '0x03', '0x04', '0x24', '0x60', '0x61', '0xa0', '0xff'];
	const words = [
		...numbers.map((byte) => pad(byte)),
		pad(contracts.counter),
		pad(contracts.faucetToken),
		pad(world.account),
		pad(world.appKey),
		pad('0xff', { dir: 'right' }),
		`0x${'ff'.repeat(32)}` as const
	];
	const selectors = [
		'execute(address,uint256,bytes)',
		'executeBatch(address[],uint256[],bytes[])',
		'transferOwnership(address)',
		'revokeSessionKey(address)',
		'setNumber(uint256)',
		'claim()',
		'approve(address,uint256)'
	].map(toFunctionSelector);

	for (let i = 0; i < count; i++) {
		// Half start from the allowed call, so that enough of them are let in.
		let message = random(2) ? world.allowedCall : starts[random(starts.length)];
		if (random(3) === 0) message = join(grow(split(message)));
		for (let edits = 1 + random(3); edits > 0; edits--) {
			const size = split(message).length;
			const change = [
				() => write(message, random(size), numbers[random(numbers.length)]),
				() => write(message, 4 + 32 * random(5), words[random(words.length)]),
				// Past the inner function, where the contract has no opinion.
				() => write(message, 136 + random(size - 136), numbers[random(numbers.length)]),
				() => write(message, 132 * random(2), selectors[random(selectors.length)])
			];
			message = change[random(change.length)]();
		}
		yield { message, removed: [1, 2, 3, 4, 5, 6].filter(() => random(3) > 0) };
	}
}

describe('any message a visitor writes', () => {
	it('is refused by the real contract, or only adds one', SWEEP, async () => {
		const world = await World.create();
		const seen = { allowed: 0, blocked: 0 };
		for (const { message } of messagesNear(world, 150, 1)) {
			const run = await own(world, message);
			const { state } = describeRun(run);
			expect(['allowed', 'blocked'], message).toContain(state);
			expect(run.counter - run.counterBefore, message).toBe(state === 'allowed' ? 1 : 0);
			expect(run, message).toMatchObject({ hole: null, damage: null });
			expect(pageText(world, run), message).not.toMatch(/undefined|NaN|Infinity|""/);
			seen[state as keyof typeof seen]++;
		}
		// Both answers have to come up, or the messages were not worth sending.
		expect(Math.min(seen.allowed, seen.blocked)).toBeGreaterThan(10);
	});

	it(
		'names the missing check that let it in, and leaves the account as it was',
		SWEEP,
		async () => {
			const world = await World.create();
			const holes = new Set<number>();
			const damages = new Set<string>();
			const before = await belongings(world);
			for (const { message, removed } of messagesNear(world, 120, 2)) {
				await without(world, ...removed);
				const run = await own(world, message);
				expect(pageText(world, run), message).not.toMatch(/undefined|NaN|Infinity|""/);
				await without(world);
				expect(await belongings(world), message).toEqual(before);
				if (run.outcome === 'executed' || run.outcome === 'reverted') {
					// The untouched contract is the judge of which check was missing.
					expect((await own(world, message)).refusedAt, message).toBe(run.hole);
					if (run.hole !== null) holes.add(run.hole);
				}
				if (run.damage) {
					damages.add(run.damage);
					expect(run.counter, message).toBe(run.counterBefore);
					expect((await world.attempt('addOne')).outcome, message).toBe('executed');
				}
			}
			expect(holes.size).toBeGreaterThan(3);
			expect(damages.size).toBeGreaterThan(1);
		}
	);

	it('can take the account over when one check is gone, and the owner gets it back', async () => {
		const world = await World.create();
		const message = write(world.allowedCall, 0, HAND_OVER);
		expect(await own(world, message)).toMatchObject({ refusedAt: 1 });

		await without(world, 1);
		const run = await own(world, message);
		expect(run).toMatchObject({ outcome: 'executed', hole: 1, damage: 'owner' });
		expect(describeRun(run)).toMatchObject({
			state: 'breached',
			reason: expect.stringContaining('new owner')
		});
		await world.revokeKey();
		await world.issueKey();
		expect((await world.attempt('addOne')).outcome).toBe('executed');
	});

	it.each([
		['a stray byte beside the right contract', [], 4, '0x01', 'not exactly the address'],
		['a length the message cannot hold', [], 131, '0xff', 'more than the message has left'],
		[
			'another owner where a call has its target',
			[1],
			0,
			concat([HAND_OVER, pad('0xac')]),
			'The bytes that hold the target'
		]
	] as const)('is refused with a reason that fits %s', async (_, removed, at, hex, reason) => {
		const world = await World.create();
		await without(world, ...removed);
		const run = await own(world, write(world.allowedCall, at, hex));
		expect(describeRun(run)).toMatchObject({
			state: 'blocked',
			reason: expect.stringContaining(reason)
		});
	});

	it('is told apart from the ready-made ones only when its bytes differ', async () => {
		const world = await World.create();
		const smuggle = attacks.smuggle(world.chain.contracts);
		expect(world.identify(smuggle)).toBe('smuggle');
		expect(world.identify(world.allowedCall)).toBe('addOne');
		expect(world.identify(write(smuggle, 230, '0x02'))).toBe('custom');
	});
});

describe('reading unusual bytes', () => {
	const contracts = {
		counter: `0x${'c0'.repeat(20)}`,
		faucetToken: `0x${'fa'.repeat(20)}`
	} as const;
	const allowed = concat([
		toFunctionSelector('execute(address,uint256,bytes)'),
		pad(contracts.counter),
		pad('0x00'),
		pad('0x60'),
		pad('0x04'),
		pad(INCREMENT, { dir: 'right', size: 32 })
	]);
	const read = (at: number, hex: Hex) => {
		const callData = write(allowed, at, hex);
		const { head, tail, detour } = readMessage(
			{ attempt: 'custom', key: 'active', callData },
			allowed,
			contracts
		);
		return Object.fromEntries([...head, ...tail, ...detour].map((field) => [field.id, field]));
	};

	it.each([
		['offset', 68, pad('0xff', { dir: 'right' }), 'Go past the end'],
		['length', 100, pad('0xff', { dir: 'right' }), 'More than there is'],
		['value', 36, pad('0xff', { dir: 'right' }), 'More ETH than exists'],
		['value', 36, pad('0x0de0b6b3a7640000'), '1 ETH'],
		['value', 36, pad('0x0de0b6b3a7640001'), 'About 1 ETH'],
		['target', 16, '0x11', 'Unknown'],
		['target', 4, '0xffff', 'Counter, plus stray bytes'],
		['action', 132, toFunctionSelector('setNumber(uint256)'), 'Set, but to no number'],
		['action', 131, '0x02', 'Add one, cut short'],
		['length', 131, '0x21', 'More than there is'],
		['offset', 99, '0x90', 'Go to 148'],
		['real-length', 99, '0x78', 'More than there is']
	] as const)('the %s with bytes from %i changed reads “%s”', (field, at, hex, reading) => {
		expect(read(at, hex)[field].reading).toBe(reading);
	});

	it('names a function where the offset points only when Solidity would get to it', () => {
		// Bytes 124 to 155 make a length that no message has.
		expect(read(99, '0x78')).not.toHaveProperty('real-action');
		// Byte 148 leaves no room for a length at all.
		expect(read(99, '0x90')).not.toHaveProperty('real-length');
		expect(read(99, '0x90').offset.note).toContain('too close to the end');
	});

	it('draws a mark where a changed byte is left out of the drawing', () => {
		const gaps = (at: number) =>
			read(at, '0x11').target.shown.filter((item) => typeof item === 'object');
		expect(gaps(20)).toEqual([{ changed: false }, { changed: true }]);
		expect(read(40, '0x11').value.shown).toEqual([{ changed: true }, 67]);
		expect(read(67, '0x11').value.shown).toEqual([67]);
	});
});

describe('writing a message', () => {
	async function open(address?: string) {
		const world = await World.create();
		const playground = new Playground({
			run: await world.attempt('addOne'),
			allowedCall: world.allowedCall,
			contracts: world.chain.contracts,
			checks: world.chain.checks,
			source: validationSource()
		});
		await Promise.all([playground.start(), address && playground.open(address)]);
		return playground;
	}

	it('sends what was written, and sends it again when its check is taken out', async () => {
		const playground = await open();
		playground.edit();
		playground.write(0, '0xf2');
		expect(playground.draftMessage?.head[0].reading).toBe('Unknown');
		playground.write(0, HAND_OVER);
		expect(playground.draftMessage?.head[0].reading).toBe('Hand over the account');
		await playground.sendDraft();
		expect(playground).toMatchObject({ draft: null, run: { attempt: 'custom', refusedAt: 1 } });

		await playground.removeBlockingCheck();
		expect(playground.run).toMatchObject({ attempt: 'custom', damage: 'owner' });
		await playground.restoreChecks();
		expect(playground.run).toMatchObject({ attempt: 'custom', refusedAt: 1 });
		playground.destroy();
	});

	it('repeats an attack from its link, missing checks included', async () => {
		const first = await open();
		await first.try('smuggle');
		await first.removeBlockingCheck();
		const link = first.link!;

		const second = await open(link);
		expect(second).toMatchObject({
			removed: [4],
			run: { attempt: 'smuggle', outcome: 'executed', counter: 999 }
		});
		expect(second.link).toBe(link);

		// A link cannot say that the key was revoked, so it would show something else.
		await second.revokeKey();
		expect(second.link).toBeNull();
		for (const playground of [first, second]) playground.destroy();
	});

	it('keeps what was written when the owner acts, and judges it by the new state', async () => {
		const playground = await open();
		await playground.try('smuggle');
		playground.edit();
		playground.write(230, '0x02');
		const draft = playground.draft;
		await playground.revokeKey();
		expect(draft?.from).toBe('smuggle');
		expect(playground).toMatchObject({ draft, keyStatus: 'revoked', step: null });
		await playground.sendDraft();
		expect(playground.run).toMatchObject({ attempt: 'custom', key: 'revoked', refusedAt: 0 });
		playground.destroy();
	});

	it('gives the app a working key before it repeats an attack from a link', async () => {
		const playground = await open();
		await playground.try('smuggle');
		const link = playground.link!;
		await playground.revokeKey();
		await playground.open(link);
		expect(playground).toMatchObject({ keyStatus: 'active', run: { refusedAt: 4 }, link });
		playground.destroy();
	});

	it('says so when a link is damaged, and carries on as usual', async () => {
		const playground = await open('#try=abc');
		expect(playground).toMatchObject({
			badLink: true,
			status: 'ready',
			run: { attempt: 'addOne' }
		});
		await playground.try('smuggle');
		expect(playground.badLink).toBe(false);
		playground.destroy();
	});

	it('stays within the size a link can hold', () => {
		let bytes = split(`0x${'00'.repeat(MAX_BYTES - 40)}`);
		bytes = grow(grow(bytes));
		expect(bytes).toHaveLength(MAX_BYTES - 8);
		expect(overwrite(bytes, bytes.length - 1, '0xaabb').slice(-1)).toEqual(['aa']);
		expect(overwrite(bytes, bytes.length - 1, '0xaabb')).toHaveLength(bytes.length);
	});
});

describe('links', () => {
	const callData = `0x${'fbff'.repeat(82)}` as Hex;
	const link = toLink({ callData, removed: [4, 6] });

	it('keep the whole message and the missing checks', () => {
		expect(isLink(link)).toBe(true);
		expect(link).toMatch(/^#try=[\w-]+&without=46$/);
		expect(readLink(link)).toEqual({ callData, removed: [4, 6] });
	});

	it.each([
		['cut short', link.slice(0, 40)],
		['shorter than the allowed call', toLink({ callData: `0x${'00'.repeat(163)}`, removed: [] })],
		['longer than the page allows', toLink({ callData: `0x${'00'.repeat(600)}`, removed: [] })],
		['with a check that does not exist', link.replace('46', '47')],
		['with the same check twice', link.replace('46', '44')],
		['with something else in it', `${link}&more=1`],
		['with characters no link has', '#try=<b>']
	])('are refused %s', (_, damaged) => {
		expect(readLink(damaged)).toBeNull();
	});
});
