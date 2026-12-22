/**
 * The route of one operation, from the app's signature to the history: the stops it
 * passes, where it ends, and what each stop has in front of it.
 */

import { ATTEMPTS, describe, type KeyStatus } from './attempts';
import { CHECKS, type CheckIndex } from './checks';
import type { Message } from './message';
import { CONFIRMATIONS } from './reorg';
import type { Run } from './world';

export type Stop =
	| {
			kind: 'signed' | 'received' | 'window' | 'call' | 'block' | 'history';
			label: string;
	  }
	| { kind: 'check'; label: string; check: CheckIndex };

export const STOPS: readonly Stop[] = [
	{ kind: 'signed', label: 'Signed' },
	{ kind: 'received', label: 'Received' },
	...CHECKS.map(({ name }, index): Stop => ({
		kind: 'check',
		label: name,
		check: index as CheckIndex
	})),
	{ kind: 'window', label: 'Still in time' },
	{ kind: 'call', label: 'Call runs' },
	{ kind: 'block', label: 'In a block' },
	{ kind: 'history', label: 'In the history' }
];

const indexOf = (kind: Stop['kind']) => STOPS.findIndex((stop) => stop.kind === kind);
const FIRST_CHECK = indexOf('check');
const WINDOW = indexOf('window');
const CALL = indexOf('call');
const HISTORY = indexOf('history');

/** Who handles the operation at which stops. The EntryPoint calls the others within its span. */
export const PLACES = [
	{ place: 'app', name: 'The app', from: 0, to: 0 },
	{ place: 'entry-point', name: 'EntryPoint', from: indexOf('received'), to: CALL },
	{ place: 'account', name: 'Your account', from: FIRST_CHECK, to: WINDOW - 1 },
	{ place: 'target', name: 'Contract', from: CALL, to: CALL },
	{ place: 'chain', name: 'The chain', from: indexOf('block'), to: indexOf('block') },
	{ place: 'indexer', name: 'The indexer', from: HISTORY, to: HISTORY }
] as const;

export type Route = {
	/** Where the request ended: at a refusal, at a call that failed, or in the history. */
	end: number;
	/** The last stop that hears of it. A failed call still gets its block and its row. */
	last: number;
	ending: 'refused' | 'failed' | 'recorded' | 'on its way';
};

export function routeOf({ outcome, refusedAt }: Pick<Run, 'outcome' | 'refusedAt'>): Route {
	switch (outcome) {
		case 'executed':
			return { end: HISTORY, last: HISTORY, ending: 'recorded' };
		case 'reverted':
			return { end: CALL, last: HISTORY, ending: 'failed' };
		case 'refused-by-entry-point':
			return { end: WINDOW, last: WINDOW, ending: 'refused' };
		case 'refused-by-account': {
			const end = FIRST_CHECK + (refusedAt ?? 0);
			return { end, last: end, ending: 'refused' };
		}
	}
}

/**
 * The stop to show first: where the run was stopped, the hole an attack came through, or
 * the start.
 */
export function openingStop(run: Pick<Run, 'attempt' | 'outcome' | 'refusedAt' | 'key'>) {
	const { end, ending } = routeOf(run);
	if (ending !== 'recorded') return end;
	if (run.attempt === 'addOne' && run.key === 'active') return 0;
	return FIRST_CHECK + ATTEMPTS[run.attempt].check;
}

/** The route while the checks are replayed one at a time. */
export function routeUpTo(check: number): Route {
	const end = FIRST_CHECK + check;
	return { end, last: end, ending: 'on its way' };
}

export type StopState = 'passed' | 'refused' | 'failed' | 'told' | 'unreached';

export function stateAt({ end, last, ending }: Route, stop: number): StopState {
	if (stop > last) return 'unreached';
	if (stop > end) return 'told';
	if (stop === end && (ending === 'refused' || ending === 'failed')) return ending;
	return 'passed';
}

/** The part of the message a stop looks at, when it looks at one. */
function fieldAt(stop: Stop, { head, tail }: Message) {
	if (stop.kind !== 'check') return undefined;
	return [...head, ...tail].find((field) => field.check === stop.check);
}

/** True where the app altered the bytes this stop reads. */
export function readsChange(stop: Stop, message: Message): boolean {
	const field = fieldAt(stop, message);
	return field ? message.changed.slice(...field.span).includes(true) : false;
}

export type Fact = { label: string; value: string; changed?: boolean };

export type Reading = {
	title: string;
	text: string;
	facts: Fact[];
	/** Lines of SmartAccount.sol that decide it. */
	lines: number[];
};

const SIGNER: Record<KeyStatus, string> = {
	active: 'The app’s temporary key',
	expired: 'The app’s temporary key',
	revoked: 'A key the owner revoked',
	replaced: 'A key from the previous owner'
};

/** What each check wants to find, in the words `readMessage` uses. */
const WANTED = [
	'A key the owner registered',
	'Run a call',
	'Counter',
	'No ETH',
	'Go to 100',
	'Room for 4 bytes or more',
	'Add one'
] as const satisfies Record<CheckIndex, string>;

/** What the visitor sees at a stop the operation reached. */
export function readStop(
	stop: Stop,
	{ run, message, checks }: { run: Run; message: Message; checks: number[] }
): Reading {
	const signer = run.attempt === 'stranger' ? 'A key the owner never registered' : SIGNER[run.key];
	/** The account keeps nothing about such a key: no contract, no function, no expiry. */
	const unknownKey = run.attempt === 'stranger' || run.key === 'revoked' || run.key === 'replaced';
	const succeeded = run.outcome === 'executed';
	const gas =
		run.gasUsed === null ? [] : [{ label: 'Gas used', value: run.gasUsed.toLocaleString('en-US') }];
	const network = run.error ? [{ label: 'Network says', value: run.error }] : [];

	switch (stop.kind) {
		case 'signed':
			return {
				title: 'The app signs what it wants',
				text: 'The signature covers the whole message. Change one byte on the way and it no longer fits.',
				facts: [
					{ label: 'Signed with', value: signer },
					{ label: 'Message', value: `${message.bytes.length} bytes` }
				],
				lines: []
			};
		case 'received':
			return {
				title: 'The EntryPoint takes it in',
				text: 'Many smart accounts share this one contract (ERC-4337). It cannot tell whether the request is allowed, so it asks your account.',
				facts: [
					{ label: 'Reads', value: 'Which account it is for' },
					{ label: 'Passes on', value: `All ${message.bytes.length} bytes, unjudged` }
				],
				lines: []
			};
		case 'check': {
			const { check } = stop;
			const refused = run.refusedAt === check;
			const field = fieldAt(stop, message);
			const nothingOnRecord = unknownKey && (check === 2 || check === 6);
			const wanted = {
				label: 'Wants',
				value: nothingOnRecord ? 'Nothing is on record for this key' : WANTED[check]
			};
			const facts: Fact[] =
				check === 0
					? [{ label: 'Reads', value: 'The signature' }, { label: 'Finds', value: signer }, wanted]
					: field
						? [
								{
									label: 'Reads',
									value: `${field.label}, bytes ${field.span[0]} to ${field.span[1] - 1}`
								},
								{ label: 'Finds', value: field.reading, changed: readsChange(stop, message) },
								wanted
							]
						: [wanted];
			const about =
				check === 0
					? 'A signature gives away which key made it. The account looks that key up in its own list.'
					: !field
						? 'This message is not one ordinary call, so the bytes in this position mean something else.'
						: nothingOnRecord
							? 'The account compares this with what its owner allowed the key to do. It has no entry for this key, so there is nothing to compare with.'
							: field.note;
			return {
				title: CHECKS[check].question,
				text: refused ? describe(run).reason : about,
				facts: refused ? [...facts, ...network] : facts,
				lines: [checks[check], checks[check] + 1]
			};
		}
		case 'window': {
			const expired = run.outcome === 'refused-by-entry-point';
			return {
				title: 'Is the key still in time?',
				text: 'The account says yes and hands back the key’s time limit. The EntryPoint, not the account, holds that against the clock.',
				facts: [
					{ label: 'Reads', value: 'The time limit from the account' },
					{
						label: 'Finds',
						value: expired
							? 'The time has passed'
							: unknownKey
								? 'No limit, as none is on record'
								: 'Time left on the key'
					},
					...network
				],
				lines: [run.line]
			};
		}
		case 'call': {
			const target = message.head.find((field) => field.check === 2);
			return {
				title: succeeded ? 'The account makes the call' : 'The call fails',
				text: describe(run).reason,
				facts: [
					...(target ? [{ label: 'Contract', value: target.reading }] : []),
					{ label: 'Your counter now', value: String(run.counter) },
					...gas
				],
				lines: []
			};
		}
		case 'block':
			return {
				title: `Block ${run.blockNumber} takes it in`,
				text: succeeded
					? 'This page’s own chain made that block. On a live network the newest blocks can still be swapped for others.'
					: 'The call failed, but the operation keeps its place in the block, marked as failed. It cannot be sent again.',
				facts: [
					{ label: 'Block', value: String(run.blockNumber) },
					{ label: 'Marked as', value: succeeded ? 'Succeeded' : 'Failed' }
				],
				lines: []
			};
		case 'history':
			return {
				title: 'The history writes it down',
				text: `Bastion’s indexer, written in Go, stays ${CONFIRMATIONS} blocks behind the newest one. Once the block is that deep, the operation gets its row. Below, you can take the block away.`,
				facts: [
					{ label: 'Waits for', value: `Block ${(run.blockNumber ?? 0) + CONFIRMATIONS}` },
					{ label: 'Writes', value: succeeded ? 'One row' : 'One row, marked as failed' }
				],
				lines: []
			};
	}
}
