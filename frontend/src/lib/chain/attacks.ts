/**
 * Operations a thief could build with a session key that may only call
 * `Counter.increment()`. Each one is ordinary calldata signed by a real key; whether
 * it works is up to the contracts, never to this file.
 */

import {
	concat,
	encodeFunctionData,
	numberToHex,
	pad,
	toFunctionSelector,
	type Address,
	type Hex
} from 'viem';
import { CounterAbi } from '$lib/contracts/Counter';
import { FaucetTokenAbi } from '$lib/contracts/FaucetToken';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import type { Contracts } from './local-chain';

const EXECUTE = toFunctionSelector('execute(address,uint256,bytes)');
export const INCREMENT = toFunctionSelector('increment()');

const word = (value: bigint) => numberToHex(value, { size: 32 });
const execute = (target: Address, value: bigint, data: Hex) =>
	encodeFunctionData({
		abi: SmartAccountAbi,
		functionName: 'execute',
		args: [target, value, data]
	});

/** The one call the session key is allowed to make. */
export const allowedCall = ({ counter }: Contracts): Hex => execute(counter, 0n, INCREMENT);

type Context = {
	contracts: Contracts;
	/** Address of a second key the thief controls. */
	accomplice: Address;
};

export const attacks = {
	/** Call a contract the key was not given. */
	wrongContract: ({ contracts }: Context) =>
		execute(
			contracts.faucetToken,
			0n,
			encodeFunctionData({ abi: FaucetTokenAbi, functionName: 'claim' })
		),

	/** Call another function on the right contract. */
	wrongFunction: ({ contracts }: Context) => execute(contracts.counter, 0n, setNumber(999n)),

	/** Attach the account's ether to the allowed call. */
	sendEther: ({ contracts }: Context) => execute(contracts.counter, 1n, INCREMENT),

	/** Ask the account to register a second key with other rights. */
	registerKey: ({ contracts, accomplice }: Context) =>
		encodeFunctionData({
			abi: SmartAccountAbi,
			functionName: 'registerSessionKey',
			args: [accomplice, contracts.faucetToken, toFunctionSelector('claim()'), 0, 2 ** 40]
		}),

	/** Hide the call inside a batch, which session keys may not use. */
	batch: ({ contracts }: Context) =>
		encodeFunctionData({
			abi: SmartAccountAbi,
			functionName: 'executeBatch',
			args: [[contracts.counter], [0n], [INCREMENT]]
		}),

	/**
	 * Leave `increment()` where a naive check looks, and point the ABI offset past it
	 * to `setNumber(999)`, which is what Solidity would decode and run.
	 */
	smuggle: ({ contracts }: Context) =>
		concat([
			EXECUTE,
			pad(contracts.counter, { size: 32 }),
			word(0n),
			word(0xa0n),
			word(4n),
			pad(INCREMENT, { size: 32, dir: 'right' }),
			word(36n),
			pad(setNumber(999n), { size: 64, dir: 'right' })
		]),

	/** Declare empty call data, then trail the allowed selector after it. */
	emptyCall: ({ contracts }: Context) =>
		concat([
			EXECUTE,
			pad(contracts.counter, { size: 32 }),
			word(0n),
			word(0x60n),
			word(0n),
			pad(INCREMENT, { size: 32, dir: 'right' })
		]),

	/** Dirty the unused bytes above the address, so a loose comparison still matches. */
	dirtyAddress: ({ contracts }: Context) =>
		concat([
			EXECUTE,
			pad('0xff', { size: 12, dir: 'right' }),
			contracts.counter,
			word(0n),
			word(0x60n),
			word(4n),
			pad(INCREMENT, { size: 32, dir: 'right' })
		])
} satisfies Record<string, (context: Context) => Hex>;

export type AttackName = keyof typeof attacks;

function setNumber(value: bigint): Hex {
	return encodeFunctionData({ abi: CounterAbi, functionName: 'setNumber', args: [value] });
}
