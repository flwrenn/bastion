import { encodeErrorResult, stringToHex, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import { formatGasCost, formatRevertReason } from './explorer';

it.each([
	['0', '0 ETH'],
	['51000', '<0.000001 ETH'],
	['999999999999', '<0.000001 ETH'],
	['1000000000000', '0.000001 ETH'],
	['1500000000000000000', '1.5 ETH'],
	['2000000000000000000', '2 ETH']
])('shows a gas cost of %s wei as %s', (wei, text) => {
	expect(formatGasCost(wei)).toBe(text);
});

describe('revert reasons', () => {
	const errorString = (message: string) =>
		encodeErrorResult({
			abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }],
			args: [message]
		});

	/** `Error("a")` with the `a` replaced by a byte that no text has. */
	const brokenString = errorString('a').replace(/61(0+)$/, 'ff$1') as Hex;

	it.each<[string, Hex, string]>([
		['the message of a require', errorString('length mismatch'), 'length mismatch'],
		['plain text', stringToHex('balance=5'), 'balance=5'],
		[
			'an error of ours that takes no arguments',
			encodeErrorResult({ abi: SmartAccountAbi, errorName: 'InvalidNewOwner' }),
			'InvalidNewOwner()'
		],
		[
			'the error our account wraps a failed call in',
			encodeErrorResult({ abi: SmartAccountAbi, errorName: 'CallFailed', args: ['0xc5ed84e5'] }),
			'CallFailed(0xc5ed84e5)'
		],
		['an error of a contract we do not know', '0x82b42900', '0x82b42900'],
		['a message that holds control characters', errorString('a\u0007b'), errorString('a\u0007b')],
		['a message that is not valid text', brokenString, brokenString],
		['text that nobody can see', '0x20e2808b', '0x20e2808b'],
		['bytes that decode to no text at all', '0xefbbbf', '0xefbbbf'],
		['nothing', '0x', '']
	])('shows %s', (_, data, text) => {
		expect(formatRevertReason(data)).toBe(text);
	});
});
