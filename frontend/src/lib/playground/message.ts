/**
 * Reads an operation's call data the way the page shows it: the fields the contract
 * checks, what each one says, and which bytes differ from the allowed call.
 */

import { toFunctionSelector, type Address, type Hex } from 'viem';
import { isOnRecord, type Result } from './attempts';
import type { CheckIndex } from './checks';

/** Byte positions, end exclusive. */
export type Span = readonly [start: number, end: number];

export type Field = {
	label: string;
	span: Span;
	/** What the bytes say, in plain words. */
	reading: string;
	/** Longer explanation, shown when the field is selected. */
	note: string;
	/** The check that reads this field. */
	check: CheckIndex;
	/** Bytes drawn large. Null marks a run of zeros or address bytes left out. */
	shown: (number | null)[];
};

export type Message = {
	/** Two hex characters per byte. */
	bytes: string[];
	/** True where a byte differs from the allowed call, or lies past its end. */
	changed: boolean[];
	/** How many bytes of the allowed call were replaced, and how many were added after it. */
	edited: number;
	appended: number;
	head: Field[];
	/** Empty when the message is not a single call, because the account stops reading. */
	tail: Field[];
	/** Where Solidity would really read, when the offset points away from `tail`. */
	detour: Field[];
};

const FUNCTION: Span = [0, 4];
const TARGET: Span = [4, 36];
const VALUE: Span = [36, 68];
const OFFSET: Span = [68, 100];
const LENGTH: Span = [100, 132];
const ACTION: Span = [132, 136];
const ADDRESS_START = 16;

const OUTER_FUNCTIONS: Record<Hex, string> = {
	[toFunctionSelector('execute(address,uint256,bytes)')]: 'Run a call',
	[toFunctionSelector('executeBatch(address[],uint256[],bytes[])')]: 'Run a batch',
	[toFunctionSelector('registerSessionKey(address,address,bytes4,uint48,uint48)')]: 'Register a key'
};
const EXECUTE = toFunctionSelector('execute(address,uint256,bytes)');
const INCREMENT = toFunctionSelector('increment()');
const SET_NUMBER = toFunctionSelector('setNumber(uint256)');
const CLAIM = toFunctionSelector('claim()');

const NO_ENTRY =
	'The account compares this with what its owner allowed the key to do. It has no entry for this key, so there is nothing to compare with.';

export function readMessage(
	run: Pick<Result, 'attempt' | 'key'> & { callData: Hex },
	allowed: Hex,
	contracts: { counter: Address; faucetToken: Address }
): Message {
	const known = isOnRecord(run);
	const bytes = split(run.callData);
	const reference = split(allowed);
	const changed = bytes.map((byte, i) => byte !== reference[i]);
	const common = {
		bytes,
		changed,
		edited: changed.slice(0, reference.length).filter(Boolean).length,
		appended: Math.max(0, bytes.length - reference.length)
	};
	const hex = ([start, end]: Span): Hex => `0x${bytes.slice(start, end).join('')}`;
	const number = (span: Span) => Number(BigInt(hex(span)));

	const outer = hex(FUNCTION);
	const single = outer === EXECUTE;
	const outerField: Field = {
		label: 'Function',
		span: FUNCTION,
		reading: OUTER_FUNCTIONS[outer] ?? 'Unknown',
		note: single
			? 'These four bytes tell the account to make one call.'
			: 'These four bytes ask the account for something other than one call.',
		check: 1,
		shown: range(FUNCTION)
	};
	if (!single) return { ...common, head: [outerField], tail: [], detour: [] };

	const describeAction = (span: Span): string => {
		switch (hex(span)) {
			case INCREMENT:
				return 'Add one';
			case SET_NUMBER:
				return `Set to ${number([span[1], span[1] + 32])}`;
			case CLAIM:
				return 'Claim tokens';
			default:
				return 'Unknown';
		}
	};

	const address = hex([ADDRESS_START, TARGET[1]]);
	const target =
		address === contracts.counter.toLowerCase()
			? 'Counter'
			: address === contracts.faucetToken.toLowerCase()
				? 'Token faucet'
				: 'Unknown';
	const padded = range([TARGET[0], ADDRESS_START]).some((i) => bytes[i] !== '00');
	const value = number(VALUE);
	const start = FUNCTION[1] + number(OFFSET);
	const moved = start !== LENGTH[0];
	const length = number(LENGTH);
	const action = describeAction(ACTION);

	const head: Field[] = [
		outerField,
		{
			label: 'Target',
			span: TARGET,
			reading: padded ? `${target}, plus a stray byte` : target,
			note: !known
				? NO_ENTRY
				: padded
					? 'The address is right, but a byte that must be zero is not.'
					: `The app chose the ${target.toLowerCase()}. The owner allowed only the counter.`,
			check: 2,
			shown: [TARGET[0], null, ADDRESS_START, null, TARGET[1] - 2, TARGET[1] - 1]
		},
		{
			label: 'Value',
			span: VALUE,
			reading: value ? `${value} wei` : 'No ETH',
			note: value
				? 'One wei is the smallest amount of ETH. The contract’s check wants zero.'
				: 'Zero, so the app sends no money.',
			check: 3,
			shown: [VALUE[1] - 1]
		}
	];
	const tail: Field[] = [
		{
			label: 'Offset',
			span: OFFSET,
			reading: `Go to ${start}`,
			note: `Counted from byte ${FUNCTION[1]}, this says the inner call starts at byte ${start}. The contract’s check wants byte ${LENGTH[0]}.`,
			check: 4,
			shown: [OFFSET[1] - 1]
		},
		{
			label: 'Length',
			span: LENGTH,
			reading: moved ? `${length} bytes here` : `Read ${length} bytes`,
			note: moved
				? 'This length belongs to the decoy. Solidity would read the one further along.'
				: 'How long the inner call is. Even a function with no arguments needs four bytes.',
			check: 5,
			shown: [LENGTH[1] - 1]
		},
		{
			label: 'Inner function',
			span: ACTION,
			reading: moved ? `${action} (decoy)` : length ? action : `${action}, left out`,
			note: !known
				? NO_ENTRY
				: moved
					? 'A check that looks at a fixed position sees the allowed function here. Solidity would run a different one.'
					: length
						? 'What the contract is asked to do. The owner allowed only “Add one”.'
						: 'These bytes say “Add one”, but the declared length leaves them out of the call.',
			check: 6,
			shown: range(ACTION)
		}
	];
	if (!moved) return { ...common, head, tail, detour: [] };

	const realLength: Span = [start, start + 32];
	const realAction: Span = [start + 32, start + 36];
	return {
		...common,
		head,
		tail,
		detour: [
			{
				label: 'Length',
				span: realLength,
				reading: `Read ${number(realLength)} bytes`,
				note: 'The length Solidity would use: one function and its argument.',
				check: 4,
				shown: [realLength[1] - 1]
			},
			{
				label: 'Inner function',
				span: realAction,
				reading: describeAction(realAction),
				note: 'The function Solidity would run if the account trusted the offset.',
				check: 4,
				shown: range(realAction)
			}
		]
	};
}

function split(hex: Hex): string[] {
	return hex.slice(2).toLowerCase().match(/../g) ?? [];
}

function range([start, end]: Span): number[] {
	return Array.from({ length: end - start }, (_, i) => start + i);
}
