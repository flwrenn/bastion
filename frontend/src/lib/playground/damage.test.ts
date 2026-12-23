import {
	concat,
	encodeFunctionData,
	erc20Abi,
	numberToHex,
	pad,
	parseEther,
	size,
	toFunctionSelector,
	type Address,
	type Hex
} from 'viem';
import { expect, it } from 'vitest';
import { ACCOMPLICE, attacks } from '$lib/chain/attacks';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import { SmartAccountFactoryAbi } from '$lib/contracts/SmartAccountFactory';
import { describe, type Damage } from './attempts';
import { MIN_BYTES } from './message';
import { belongings, own, without } from './testing';
import { validationSource, World } from './world';

const EVERY_CHECK = [0, 1, 2, 3, 4, 5, 6];
const call = (target: Address, data: Hex, value = 0n) =>
	encodeFunctionData({
		abi: SmartAccountAbi,
		functionName: 'execute',
		args: [target, value, data]
	});
const revoke = (key: Address) =>
	encodeFunctionData({ abi: SmartAccountAbi, functionName: 'revokeSessionKey', args: [key] });
const handTo = (owner: Address) =>
	encodeFunctionData({ abi: SmartAccountAbi, functionName: 'transferOwnership', args: [owner] });
const approve = encodeFunctionData({
	abi: erc20Abi,
	functionName: 'approve',
	args: [ACCOMPLICE, 5n]
});
const setToTheLimit = concat([toFunctionSelector('setNumber(uint256)'), `0x${'ff'.repeat(32)}`]);

/** The account cannot check a shorter message, and the page cannot send one. */
const roomy = (message: Hex) =>
	pad(message, { dir: 'right', size: Math.max(MIN_BYTES, size(message)) });

const harm: [string, Damage, (world: World, owner: Address) => Hex][] = [
	['a new owner', 'owner', () => handTo(ACCOMPLICE)],
	// The same owner again, but every key stops working.
	['the account handed to its own owner', 'lostKey', (_, owner) => handTo(owner)],
	['a revoked key', 'lostKey', (world) => revoke(world.appKey)],
	['a second key', 'newKey', (world) => attacks.registerKey(world.chain.contracts)],
	['ETH sent away', 'ether', () => call(ACCOMPLICE, '0x', parseEther('0.5'))],
	['claimed tokens', 'tokens', (world) => attacks.wrongContract(world.chain.contracts)],
	['tokens signed away', 'tokens', (world) => call(world.chain.contracts.faucetToken, approve)],
	// There the counter would refuse to add one ever again.
	[
		'a counter at its limit',
		'counter',
		(world) => call(world.chain.contracts.counter, setToTheLimit)
	]
];

it.each(harm)('names and undoes %s', async (_, damage, write) => {
	const world = await World.create();
	const before = await belongings(world);
	await without(world, ...EVERY_CHECK);
	const run = await own(world, roomy(write(world, before.owner)));
	expect(run).toMatchObject({ outcome: 'executed', damage, counter: 0 });

	await without(world);
	expect(await belongings(world)).toEqual(before);
	expect((await world.attempt('addOne')).outcome).toBe('executed');
});

it('lets the counter go on from the highest number an attack can leave', async () => {
	const world = await World.create();
	const highest = pad(numberToHex(Number.MAX_SAFE_INTEGER));
	const set = concat([toFunctionSelector('setNumber(uint256)'), highest]);
	await without(world, 6);
	const run = await own(world, call(world.chain.contracts.counter, set));
	expect(run).toMatchObject({ counter: Number.MAX_SAFE_INTEGER, damage: null });

	await without(world);
	expect(await world.attempt('addOne')).toMatchObject({ outcome: 'executed', damage: null });
	expect(await world.chain.counterOf(world.account)).toBe(2n ** 53n);
});

it('survives a call to any precompiled contract', async () => {
	const world = await World.create();
	await without(world, ...EVERY_CHECK);
	for (let address = 1; address <= 17; address++) {
		const target = pad(numberToHex(address), { size: 20 });
		const run = await own(world, roomy(call(target, '0x12345678')));
		expect(['executed', 'reverted'], target).toContain(run.outcome);
	}
});

it('does not mistake another account for the visitor’s', async () => {
	const world = await World.create();
	const { factory } = world.chain.contracts;
	const deploy = { abi: SmartAccountFactoryAbi, args: [world.account, 5n] } as const;
	await without(world, ...EVERY_CHECK);
	await own(world, call(factory, encodeFunctionData({ ...deploy, functionName: 'createAccount' })));
	const other = await world.chain.read({
		...deploy,
		address: factory,
		functionName: 'getAddress'
	});

	const run = await own(world, call(other, handTo(ACCOMPLICE)));
	expect(run).toMatchObject({ outcome: 'executed', damage: null });
	expect(describe(run).reason).toContain('as they were');
});

it('explains a message by its own validation, even when it asks for another', async () => {
	const world = await World.create();
	const inner = {
		sender: world.account,
		nonce: 0n,
		initCode: '0x',
		callData: world.allowedCall,
		accountGasLimits: pad('0x00'),
		preVerificationGas: 0n,
		gasFees: pad('0x00'),
		paymasterAndData: '0x',
		signature: `0x${'11'.repeat(65)}`
	} as const;
	await without(world, ...EVERY_CHECK);
	const run = await own(
		world,
		encodeFunctionData({
			abi: SmartAccountAbi,
			functionName: 'validateUserOp',
			args: [inner, pad('0x01'), 0n]
		})
	);
	const { firstLine, lines } = validationSource();
	expect(run.outcome).toBe('executed');
	expect(lines[run.line - firstLine]).toContain('_packValidationData');
});
