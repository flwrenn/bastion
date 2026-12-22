import { encodeFunctionData, getAddress, keccak256, parseEther, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { beforeEach, describe, expect, it } from 'vitest';
import { artifacts } from '$lib/contracts/artifacts';
import { FaucetTokenAbi } from '$lib/contracts/FaucetToken';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import { allowedCall, attacks, INCREMENT, type AttackName } from './attacks';
import { entryPointCode, senderCreatorCode } from './canonical';
import { LocalChain, type Operation } from './local-chain';

const NOW = 1_800_000_000;
const HOUR = 3600;
const ACCOMPLICE = '0x00000000000000000000000000000000000000AC' as const;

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
			const operation = await world.asKey(
				attacks[name]({ contracts: chain.contracts, accomplice: ACCOMPLICE })
			);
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
		const callData = attacks.registerKey({ contracts: chain.contracts, accomplice: ACCOMPLICE });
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
			const callData = attacks[name]({
				contracts: chain.contracts,
				accomplice: ACCOMPLICE
			});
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
		const context = { contracts: chain.contracts, accomplice: ACCOMPLICE };
		await chain.removeChecks([lineOf('!= 0x60) {')]);

		expect((await world.asKey(attacks.sendEther(context))).outcome.status).toBe('refused');
		expect((await world.asKey(attacks.smuggle(context))).outcome).toEqual({ status: 'executed' });
		expect(await chain.counterOf(account)).toBe(999n);

		await chain.removeChecks([]);
		expect((await world.asKey(attacks.smuggle(context))).outcome.status).toBe('refused');
	});

	it.each([
		['wrongContract', 'bytes32(callData[4:36]) !=', 'innerSelector'],
		['wrongFunction', 'innerSelector != sk.allowedSelector', null],
		['sendEther', 'callData[36:68])) != 0', null],
		['emptyCall', 'dataLen < 4', null],
		['dirtyAddress', 'bytes32(callData[4:36]) !=', null]
	] as const)('%s without its check', async (name, check, nextGuard) => {
		const { chain } = world;
		const context = { contracts: chain.contracts, accomplice: ACCOMPLICE };
		await chain.removeChecks([lineOf(check)]);
		const operation = await world.asKey(attacks[name](context));
		if (nextGuard) expect(guardOf(operation)).toContain(nextGuard);
		else expect(operation.outcome.status).not.toBe('refused');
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
		world.chain.advanceTime(2 * HOUR);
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

it('reports the gas the EntryPoint charged, which is what the indexer stores', async () => {
	const context = { contracts: world.chain.contracts, accomplice: ACCOMPLICE };
	const included = await world.asKey(allowedCall(world.chain.contracts));
	const event = included.events.find(({ name }) => name === 'UserOperationEvent');
	expect(included.gasUsed).toBe(event?.args.actualGasUsed);
	expect((await world.asKey(attacks.sendEther(context))).gasUsed).toBeNull();
});

it('gives operations sent at the same moment their own nonces', async () => {
	const call = allowedCall(world.chain.contracts);
	const operations = await Promise.all([world.asKey(call), world.asKey(call), world.asKey(call)]);
	expect(operations.map(({ outcome }) => outcome.status)).toEqual(Array(3).fill('executed'));
	expect(await world.chain.counterOf(world.account)).toBe(3n);
});

it('keeps operations sent at the same moment from corrupting each other', async () => {
	const { chain, account } = world;
	const context = { contracts: chain.contracts, accomplice: ACCOMPLICE };
	const [ok, refused, count] = await Promise.all([
		world.asKey(allowedCall(chain.contracts)),
		world.asKey(attacks.sendEther(context)),
		chain.counterOf(account)
	]);
	expect(ok.outcome.status).toBe('executed');
	expect(guardOf(refused)).toContain('callData[36:68]');
	expect([0n, 1n]).toContain(count);
});
