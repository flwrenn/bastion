import { encodeFunctionData, getAddress, keccak256, parseEther, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { beforeEach, describe, expect, it } from 'vitest';
import { artifacts } from '$lib/contracts/artifacts';
import { FaucetTokenAbi } from '$lib/contracts/FaucetToken';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import { ACCOMPLICE, allowedCall, attacks, INCREMENT, type AttackName } from './attacks';
import { entryPointCode, senderCreatorCode } from './canonical';
import { LocalChain, type Operation } from './local-chain';

const NOW = 1_800_000_000;
const HOUR = 3600;

const sourceLines = artifacts.smartAccount.source.split('\n');
/** The `if` guarding a refusal, so a test names the check instead of a line number. */
function guardOf(operation: Operation): string {
	const line = operation.validation.decidedAt;
	if (line === null) return 'undecided';
	let i = line - 1;
	while (i > 0 && !sourceLines[i].trim().startsWith('if (')) i--;
	return sourceLines[i].trim();
}

async function setup() {
	const chain = await LocalChain.create(NOW);
	const owner = privateKeyToAccount(generatePrivateKey());
	const sessionKey = privateKeyToAccount(generatePrivateKey());
	const account = await chain.accountAddress(owner.address);
	const asOwner = (functionName: string, args: unknown[], deploy = false) =>
		chain.send({
			signer: owner,
			account,
			callData: encodeFunctionData({ abi: SmartAccountAbi, functionName, args } as Parameters<
				typeof encodeFunctionData
			>[0]),
			...(deploy && { deployFor: owner.address })
		});
	const asKey = (callData: Hex, signer = sessionKey) => chain.send({ signer, account, callData });

	const deployment = await asOwner('execute', [account, 0n, '0x'], true);
	await chain.fund(account, parseEther('1'));
	const registration = await asOwner('registerSessionKey', [
		sessionKey.address,
		chain.contracts.counter,
		INCREMENT,
		chain.time - 1,
		chain.time + HOUR
	]);
	return { chain, owner, sessionKey, account, asOwner, asKey, deployment, registration };
}

let world: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
	world = await setup();
});

it('runs the EntryPoint bytecode deployed on Sepolia', () => {
	expect(keccak256(entryPointCode)).toBe(
		'0x8db5ff695839d655407cc8490bb7a5d82337a86a6b39c3f0258aa6c3b582fc58'
	);
	expect(keccak256(senderCreatorCode)).toBe(
		'0x283c9d14378f5f4c4e24045b87d621d48443fa5b4af7dd7180a599b3756a7689'
	);
});

it('deploys the account inside its first operation, at the address known beforehand', () => {
	const deployed = world.deployment.events.find((event) => event.name === 'AccountDeployed');
	expect(getAddress(deployed?.args.sender as Hex)).toBe(getAddress(world.account));
	expect(world.deployment.outcome).toEqual({ status: 'executed' });
	expect(world.registration.outcome).toEqual({ status: 'executed' });
});

it('lets the session key make the call it was given', async () => {
	const operation = await world.asKey(allowedCall(world.chain.contracts));
	expect(operation.outcome).toEqual({ status: 'executed' });
	expect(sourceLines[operation.validation.decidedAt! - 1]).toContain('_packValidationData');
	expect(await world.chain.counterOf(world.account)).toBe(1n);
});

describe('attacks with a valid session key', () => {
	const guards: Record<AttackName, string> = {
		wrongContract: 'if (bytes32(callData[4:36]) !=',
		dirtyAddress: 'if (bytes32(callData[4:36]) !=',
		wrongFunction: 'if (innerSelector != sk.allowedSelector)',
		sendEther: 'if (uint256(bytes32(callData[36:68])) != 0)',
		registerKey: 'if (callData.length < 136 || bytes4(callData[:4]) != this.execute.selector)',
		batch: 'if (callData.length < 136 || bytes4(callData[:4]) != this.execute.selector)',
		smuggle: 'if (uint256(bytes32(callData[68:100])) != 0x60)',
		emptyCall: 'if (dataLen < 4 || dataLen > callData.length - 132)'
	};

	it.each(Object.entries(guards) as [AttackName, string][])(
		'%s is refused by its own check and changes nothing',
		async (name, guard) => {
			const { chain, account } = world;
			const block = chain.blockNumber;
			const operation = await world.asKey(attacks[name](chain.contracts));
			expect(operation.outcome).toEqual({
				status: 'refused',
				by: 'account',
				error: 'AA24 signature error'
			});
			expect(guardOf(operation)).toContain(guard);
			expect(operation.blockNumber).toBeNull();
			expect(chain.blockNumber).toBe(block);
			expect(await chain.counterOf(account)).toBe(0n);
			expect(await chain.balanceOf(account)).toBe(parseEther('1'));
		}
	);

	it('registerKey would work if the owner signed it', async () => {
		const { chain, owner, account } = world;
		const callData = attacks.registerKey(chain.contracts);
		expect((await world.asKey(callData, owner)).outcome).toEqual({ status: 'executed' });
		const [target] = await chain.read({
			address: account,
			abi: SmartAccountAbi,
			functionName: 'sessionKeys',
			args: [ACCOMPLICE]
		});
		expect(target.toLowerCase()).toBe(chain.contracts.faucetToken);
	});

	it.each(['wrongFunction', 'smuggle', 'batch'] as const)(
		'%s would work if the owner signed it, so the check is what stops it',
		async (name) => {
			const { chain, owner, account } = world;
			const callData = attacks[name](chain.contracts);
			const operation = await world.asKey(callData, owner);
			expect(operation.outcome).toEqual({ status: 'executed' });
			expect(await chain.counterOf(account)).toBe(name === 'batch' ? 1n : 999n);
		}
	);
});

describe('removing a check', () => {
	const lineOf = (text: string) => sourceLines.findIndex((line) => line.includes(text)) + 1;

	it('finds all seven checks, in the order they run', () => {
		const inSource = sourceLines.flatMap((line, i) =>
			line.startsWith('        if (') ? i + 1 : []
		);
		const start = lineOf('function _validateSessionKey(');
		const end = lineOf('function _currentSessionKeys(');
		const expected = inSource.filter((line) => line > start && line < end);
		expect(expected).toHaveLength(7);
		expect(world.chain.checks).toEqual(expected);
	});

	it('lets through exactly the attack that check was stopping', async () => {
		const { chain, account } = world;
		await chain.removeChecks([lineOf('!= 0x60) {')]);

		expect((await world.asKey(attacks.sendEther(chain.contracts))).outcome.status).toBe('refused');
		expect((await world.asKey(attacks.smuggle(chain.contracts))).outcome).toEqual({
			status: 'executed'
		});
		expect(await chain.counterOf(account)).toBe(999n);

		await chain.removeChecks([]);
		expect((await world.asKey(attacks.smuggle(chain.contracts))).outcome.status).toBe('refused');
	});

	it('names every removed check that would have refused, and no other', async () => {
		const { chain } = world;
		const waivedBy = async (callData: Hex) => (await world.asKey(callData)).validation.waived;
		await chain.removeChecks(chain.checks);
		const [, single, target, , offset, , selector] = chain.checks;
		expect(await waivedBy(allowedCall(chain.contracts))).toEqual([]);
		expect(await waivedBy(attacks.smuggle(chain.contracts))).toEqual([offset]);
		expect(await waivedBy(attacks.wrongContract(chain.contracts))).toEqual([target, selector]);
		expect((await waivedBy(attacks.batch(chain.contracts)))[0]).toBe(single);

		await chain.removeChecks([]);
		expect(await waivedBy(attacks.smuggle(chain.contracts))).toEqual([]);
	});

	it('rejects a line that is not a check', async () => {
		await expect(world.chain.removeChecks([1])).rejects.toThrow('not a session-key check');
	});
});

describe('keys that should no longer work', () => {
	const unregistered = 'if (sk.validUntil == 0)';

	it('refuses a key the owner never registered', async () => {
		const stranger = privateKeyToAccount(generatePrivateKey());
		const operation = await world.asKey(allowedCall(world.chain.contracts), stranger);
		expect(guardOf(operation)).toContain(unregistered);
	});

	it('refuses a revoked key', async () => {
		await world.asOwner('revokeSessionKey', [world.sessionKey.address]);
		const operation = await world.asKey(allowedCall(world.chain.contracts));
		expect(guardOf(operation)).toContain(unregistered);
	});

	it('refuses every earlier key after the account changes owner', async () => {
		await world.asOwner('transferOwnership', [world.chain.contracts.counter]);
		const operation = await world.asKey(allowedCall(world.chain.contracts));
		expect(guardOf(operation)).toContain(unregistered);
	});

	it('has the EntryPoint refuse an expired key that the account itself accepts', async () => {
		await world.chain.advanceTime(2 * HOUR);
		const operation = await world.asKey(allowedCall(world.chain.contracts));
		expect(operation.outcome).toEqual({
			status: 'refused',
			by: 'entryPoint',
			error: 'AA22 expired or not due'
		});
		expect(sourceLines[operation.validation.decidedAt! - 1]).toContain('_packValidationData');
	});
});

it('includes an operation whose call reverts, and reports the revert data', async () => {
	const claim = encodeFunctionData({ abi: FaucetTokenAbi, functionName: 'claim' });
	const target = world.chain.contracts.faucetToken;
	expect((await world.asOwner('execute', [target, 0n, claim])).outcome.status).toBe('executed');

	const second = await world.asOwner('execute', [target, 0n, claim]);
	expect(second.outcome.status).toBe('reverted');
	expect(second.blockNumber).toBe(world.chain.blockNumber);
	expect(second.outcome.status === 'reverted' && second.outcome.revertData).not.toBe('0x');
});

it('charges the gas a node charges for the same operations', async () => {
	const { chain, deployment, registration } = world;
	const first = await world.asKey(allowedCall(chain.contracts));
	const second = await world.asKey(allowedCall(chain.contracts));
	// Measured by sending these four to anvil 1.5.1 with `--hardfork prague`.
	expect([deployment, registration, first, second].map(({ gasUsed }) => gasUsed)).toEqual([
		278484n,
		142605n,
		130460n,
		115070n
	]);
	expect((await world.asKey(attacks.sendEther(chain.contracts))).gasUsed).toBeNull();
});

it('gives operations sent at the same moment their own nonces', async () => {
	const call = allowedCall(world.chain.contracts);
	const operations = await Promise.all([world.asKey(call), world.asKey(call), world.asKey(call)]);
	expect(operations.map(({ outcome }) => outcome.status)).toEqual(Array(3).fill('executed'));
	expect(await world.chain.counterOf(world.account)).toBe(3n);
});

it('keeps operations sent at the same moment from corrupting each other', async () => {
	const { chain, account } = world;
	const [ok, refused, count, , funds] = await Promise.all([
		world.asKey(allowedCall(chain.contracts)),
		world.asKey(attacks.sendEther(chain.contracts)),
		chain.counterOf(account),
		chain.fund(account, 5n),
		chain.balanceOf(account),
		chain.advanceTime(2 * HOUR)
	]);
	expect(ok.outcome.status).toBe('executed');
	expect(guardOf(refused)).toContain('callData[36:68]');
	expect(count).toBe(1n);
	expect(funds).toBe(parseEther('1') + 5n);
});

it('forgets what an operation changed when asked to, but not that time passed', async () => {
	const { chain, owner, account } = world;
	const elsewhere = '0x00000000000000000000000000000000000000ff';
	const pay = (undo: () => Promise<boolean>) =>
		chain.send({
			signer: owner,
			account,
			callData: encodeFunctionData({
				abi: SmartAccountAbi,
				functionName: 'execute',
				args: [elsewhere, 7n, '0x']
			}),
			undo
		});
	const block = chain.blockNumber;

	expect(await pay(async () => true)).toMatchObject({ outcome: { status: 'executed' }, spent: 7n });
	expect(await chain.balanceOf(elsewhere)).toBe(0n);
	expect(await chain.balanceOf(account)).toBe(parseEther('1'));
	expect(chain.blockNumber).toBe(block + 1n);

	expect((await pay(async () => false)).outcome.status).toBe('executed');
	expect(await chain.balanceOf(elsewhere)).toBe(7n);

	// An `undo` that throws must not leave the chain half way.
	await expect(
		pay(async () => {
			throw new Error('no');
		})
	).rejects.toThrow('no');
	expect(await chain.balanceOf(elsewhere)).toBe(7n);
	expect((await world.asKey(allowedCall(chain.contracts))).outcome.status).toBe('executed');
});
