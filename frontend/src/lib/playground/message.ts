/**
 * Reads an operation's call data the way the page shows it: the fields the contract
 * checks, what each one says, and which bytes differ from the allowed call. The visitor
 * can write any bytes, so nothing about their values is taken for granted.
 */

import { formatEther, numberToHex, pad, toFunctionSelector, type Address, type Hex } from 'viem';
import { isOnRecord, showCount, type Result } from './attempts';
import type { CheckIndex } from './checks';

/** Up to here the contract reads fixed positions, so a shorter message has fields missing. */
export const MIN_BYTES = 136;

/** Byte positions, end exclusive. */
export type Span = readonly [start: number, end: number];

/** Bytes that a field leaves out of its drawing. */
export type Gap = { changed: boolean };

/** A value worth trying in a field. */
export type Choice = { label: string; bytes: Hex };

export type Field = {
	id: string;
	label: string;
	span: Span;
	/** What the bytes say, in plain words. */
	reading: string;
	/** Longer explanation, shown when the field is selected. */
	note: string;
	/** The check that reads this field. */
	check: CheckIndex;
	/** Positions of the bytes drawn large, and the gaps between them. */
	shown: (number | Gap)[];
	choices: Choice[];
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
	/** Where Solidity would really read, when the offset points at other bytes than `tail`. */
	detour: Field[];
};

const FUNCTION: Span = [0, 4];
const TARGET: Span = [4, 36];
const VALUE: Span = [36, 68];
const OFFSET: Span = [68, 100];
const LENGTH: Span = [100, 132];
const ACTION: Span = [132, 136];
const ADDRESS_START = 16;

const EXECUTE = toFunctionSelector('execute(address,uint256,bytes)');
const BATCH = toFunctionSelector('executeBatch(address[],uint256[],bytes[])');
const HAND_OVER = toFunctionSelector('transferOwnership(address)');
const OUTER_FUNCTIONS: Record<Hex, string> = {
	[EXECUTE]: 'Run a call',
	[BATCH]: 'Run a batch',
	[HAND_OVER]: 'Hand over the account',
	[toFunctionSelector('registerSessionKey(address,address,bytes4,uint48,uint48)')]:
		'Register a key',
	[toFunctionSelector('revokeSessionKey(address)')]: 'Revoke a key'
};
const INCREMENT = toFunctionSelector('increment()');
const SET_NUMBER = toFunctionSelector('setNumber(uint256)');
const CLAIM = toFunctionSelector('claim()');
/** `setNumber` takes its selector and one word. */
const SET_NUMBER_LENGTH = 36;

const word = (value: number) => numberToHex(value, { size: 32 });
const OUTER_CHOICES: Choice[] = [EXECUTE, BATCH, HAND_OVER].map((bytes) => ({
	label: OUTER_FUNCTIONS[bytes],
	bytes
}));
const VALUE_CHOICES: Choice[] = [
	{ label: 'No ETH', bytes: word(0) },
	{ label: '1 wei', bytes: word(1) }
];
const OFFSET_CHOICES: Choice[] = [
	{ label: 'Go to 100', bytes: word(0x60) },
	{ label: 'Go to 164', bytes: word(0xa0) }
];
const LENGTH_CHOICES: Choice[] = [0, 4, SET_NUMBER_LENGTH].map((length) => ({
	label: `${length} bytes`,
	bytes: word(length)
}));
const ACTION_CHOICES: Choice[] = [
	{ label: 'Add one', bytes: INCREMENT },
	{ label: 'Set the counter', bytes: SET_NUMBER },
	{ label: 'Claim tokens', bytes: CLAIM }
];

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
	const isInside = ([, end]: Span) => end <= bytes.length;
	/** A word as a position or a length. Anything past the end is as good as infinite. */
	const size = (span: Span) => {
		const value = BigInt(hex(span));
		return value > BigInt(bytes.length) ? Infinity : Number(value);
	};
	/** A zero added at the end is only room, so leaving it out hides nothing. */
	const matters = (i: number) => changed[i] && (i < reference.length || bytes[i] !== '00');
	/** The bytes at these positions, and a gap wherever a changed byte would go unseen. */
	const draw = (span: Span, positions: number[], gaps = false) => {
		const shown: (number | Gap)[] = [];
		let next = span[0];
		for (const position of positions) {
			const hidden = range([next, position]).some(matters);
			if (hidden || (gaps && position > next)) shown.push({ changed: hidden });
			shown.push(position);
			next = position + 1;
		}
		return shown;
	};
	const last = (span: Span) => draw(span, [span[1] - 1]);

	const outer = hex(FUNCTION);
	const single = outer === EXECUTE;
	const outerField: Field = {
		id: 'function',
		label: 'Function',
		span: FUNCTION,
		reading: OUTER_FUNCTIONS[outer] ?? 'Unknown',
		note: single
			? 'These four bytes tell the account to make one call.'
			: 'These four bytes ask the account for something other than one call.',
		check: 1,
		shown: range(FUNCTION),
		choices: OUTER_CHOICES
	};
	if (!single) return { ...common, head: [outerField], tail: [], detour: [] };

	/** What a call says when it starts at `span` and declares this many bytes. */
	const describeAction = (span: Span, length: number): string => {
		switch (hex(span)) {
			case INCREMENT:
				return 'Add one';
			case SET_NUMBER: {
				const argument: Span = [span[1], span[1] + 32];
				if (length < SET_NUMBER_LENGTH || !isInside(argument)) return 'Set, but to no number';
				return `Set to ${showCount(Number(BigInt(hex(argument))))}`;
			}
			case CLAIM:
				return 'Claim tokens';
			default:
				return 'Unknown';
		}
	};
	const readBytes = (length: number) =>
		length === Infinity ? 'More than there is' : `Read ${length} bytes`;

	const address = hex([ADDRESS_START, TARGET[1]]);
	const target =
		address === contracts.counter.toLowerCase()
			? 'Counter'
			: address === contracts.faucetToken.toLowerCase()
				? 'Token faucet'
				: 'Unknown';
	const stray = range([TARGET[0], ADDRESS_START]).filter((i) => bytes[i] !== '00').length;
	const value = BigInt(hex(VALUE));
	const start = FUNCTION[1] + size(OFFSET);
	const moved = start !== LENGTH[0];
	const realLength: Span = [start, start + 32];
	const realAction: Span = [start + 32, start + 36];
	const pastTheEnd = !isInside(realLength);
	const length = size(LENGTH);
	const action = describeAction(ACTION, length);

	const head: Field[] = [
		outerField,
		{
			id: 'target',
			label: 'Target',
			span: TARGET,
			reading: stray ? `${target}, plus ${stray === 1 ? 'a stray byte' : 'stray bytes'}` : target,
			note: !known
				? NO_ENTRY
				: stray
					? 'The bytes before an address must be zero. Here they are not.'
					: target === 'Unknown'
						? 'This page has no name for that address. The owner allowed only the counter.'
						: `The app chose the ${target.toLowerCase()}. The owner allowed only the counter.`,
			check: 2,
			shown: draw(TARGET, [TARGET[0], ADDRESS_START, TARGET[1] - 2, TARGET[1] - 1], true),
			choices: [
				{ label: 'Counter', bytes: pad(contracts.counter) },
				{ label: 'Token faucet', bytes: pad(contracts.faucetToken) }
			]
		},
		{
			id: 'value',
			label: 'Value',
			span: VALUE,
			reading: showEther(value),
			note: value
				? `${value === 1n ? 'One wei is the smallest amount of ETH' : `The app attaches ${formatEther(value)} ETH`}. The contract’s check wants zero.`
				: 'Zero, so the app sends no money.',
			check: 3,
			shown: last(VALUE),
			choices: VALUE_CHOICES
		}
	];
	const tail: Field[] = [
		{
			id: 'offset',
			label: 'Offset',
			span: OFFSET,
			reading: pastTheEnd ? 'Go past the end' : `Go to ${start}`,
			note: pastTheEnd
				? `This points past the end of the message. The contract’s check wants byte ${LENGTH[0]}.`
				: `Counted from byte ${FUNCTION[1]}, this says the inner call starts at byte ${start}. The contract’s check wants byte ${LENGTH[0]}.`,
			check: 4,
			shown: last(OFFSET),
			choices: OFFSET_CHOICES
		},
		{
			id: 'length',
			label: 'Length',
			span: LENGTH,
			reading: moved && length !== Infinity ? `${length} bytes here` : readBytes(length),
			note: moved
				? `This length belongs to the decoy. Solidity would ${pastTheEnd ? 'look past the end of the message' : 'read the one the offset points to'}.`
				: length > bytes.length - ACTION[0]
					? 'The message ends before that. The contract’s check wants a length that fits.'
					: 'How long the inner call is. Even a function with no arguments needs four bytes.',
			check: 5,
			shown: last(LENGTH),
			choices: LENGTH_CHOICES
		},
		{
			id: 'action',
			label: 'Inner function',
			span: ACTION,
			reading: moved
				? `${action} (decoy)`
				: length === 0
					? `${action}, left out`
					: length < 4
						? `${action}, cut short`
						: action,
			note: !known
				? NO_ENTRY
				: moved
					? 'A check that looks at a fixed position sees this function. Solidity would look where the offset points.'
					: length < 4
						? 'The declared length leaves some or all of these bytes out of the call.'
						: 'What the contract is asked to do. The owner allowed only “Add one”.',
			check: 6,
			shown: range(ACTION),
			choices: ACTION_CHOICES
		}
	];
	if (!moved || pastTheEnd) return { ...common, head, tail, detour: [] };

	const actual = size(realLength);
	const detour: Field[] = [
		{
			id: 'real-length',
			label: 'Length',
			span: realLength,
			reading: readBytes(actual),
			note: 'The length Solidity would use for the inner call.',
			check: 4,
			shown: last(realLength),
			choices: LENGTH_CHOICES
		}
	];
	if (isInside(realAction)) {
		detour.push({
			id: 'real-action',
			label: 'Inner function',
			span: realAction,
			reading: describeAction(realAction, actual),
			note: 'The function Solidity would run if the account trusted the offset.',
			check: 4,
			shown: range(realAction),
			choices: ACTION_CHOICES
		});
	}
	return { ...common, head, tail, detour };
}

function showEther(wei: bigint): string {
	if (wei === 0n) return 'No ETH';
	if (wei < 1_000_000n) return `${wei} wei`;
	const exact = formatEther(wei);
	if (exact.length <= 6) return `${exact} ETH`;
	const ether = Number(exact);
	return ether > 1e9 ? 'More ETH than exists' : `About ${Number(ether.toPrecision(3))} ETH`;
}

export function split(hex: Hex): string[] {
	return hex.slice(2).toLowerCase().match(/../g) ?? [];
}

function range([start, end]: Span): number[] {
	return Array.from({ length: end - start }, (_, i) => start + i);
}
