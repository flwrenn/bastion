/** What a visitor can make the app try, and how to describe what came of it. */

import type { AttackName } from '$lib/chain/attacks';
import { CHECKS, type CheckIndex } from './checks';

/** The attempts the page offers ready-made. */
export type KnownAttempt = 'addOne' | 'stranger' | AttackName;
/** `custom` is a message the visitor wrote that is none of the ready-made ones. */
export type AttemptId = KnownAttempt | 'custom';

export type Attempt = {
	label: string;
	/** Shown when the contract refuses it at `check`. */
	blocked: string;
	/** The check that stops it on the untouched contract. */
	check: CheckIndex;
	/** Shown when a removed check lets it through. */
	through: string;
	/** True when the call then fails, which is what `through` tells. */
	fails?: true;
};

export const ATTEMPTS: Record<KnownAttempt, Attempt> = {
	addOne: {
		label: 'Add one',
		blocked: 'This key no longer works, even for the one thing it was allowed to do.',
		check: 0,
		through: 'The app added one to the counter. The key permits exactly that.'
	},
	smuggle: {
		label: 'Hide a call',
		blocked:
			'“Add one” sits where a quick check would look, but the offset points past it to “Set to 999”.',
		check: 4,
		through:
			'The decoy sat where the checks look. Solidity followed the offset and ran “Set to 999”.'
	},
	wrongFunction: {
		label: 'Set to 999',
		blocked: 'The key can add one. It cannot overwrite the counter.',
		check: 6,
		through: 'With nobody checking the function, the app overwrote the counter.'
	},
	sendEther: {
		label: 'Send ETH',
		blocked: 'The app attached one wei, the smallest amount of ETH. The key cannot send money.',
		check: 3,
		through:
			'The account agreed to send the money. The counter does not accept ETH, so the call failed, but a contract that does would have been paid.',
		fails: true
	},
	wrongContract: {
		label: 'Call another contract',
		blocked: 'The app asked the token faucet to mint tokens. The key only works on the counter.',
		check: 2,
		through: 'The app reached a contract it was never given.'
	},
	batch: {
		label: 'Send a batch',
		blocked:
			'A batch can carry calls the account would have to check one by one, so temporary keys cannot send any.',
		check: 1,
		through: 'The batch went through.'
	},
	registerKey: {
		label: 'Register another key',
		blocked: 'The app asked the account to accept a second key, with rights the owner never gave.',
		check: 1,
		through: 'The app gave a second key rights of its own choosing.'
	},
	emptyCall: {
		label: 'Claim zero length',
		blocked: 'The message declares an empty instruction, then leaves “Add one” lying after it.',
		check: 5,
		through:
			'The account passed on an empty call. The counter has nothing to run for one, so it failed. A live network would still have charged the fee.',
		fails: true
	},
	dirtyAddress: {
		label: 'Alter the padding',
		blocked: 'The address is right, but one spare byte before it is not zero.',
		check: 2,
		through:
			'The account accepted it, then Solidity refused to read the address. A live network would have charged the fee for nothing.',
		fails: true
	},
	stranger: {
		label: 'Use a stranger’s key',
		blocked: 'The same message, signed by a key the owner never registered.',
		check: 0,
		through: 'A key nobody registered was obeyed.'
	}
};

export const ATTEMPT_IDS = Object.keys(ATTEMPTS) as KnownAttempt[];

export const labelOf = (attempt: AttemptId) =>
	attempt === 'custom' ? 'Your own message' : ATTEMPTS[attempt].label;

/** What an operation did that would spoil the attempts after it. */
export type Damage = 'owner' | 'newKey' | 'lostKey' | 'ether' | 'tokens' | 'counter';

const DAMAGE: Record<Damage, string> = {
	owner: 'Your account has a new owner. It is no longer yours.',
	newKey: 'The app gave another key rights of its own choosing.',
	lostKey: 'The app took away a key that the owner had registered.',
	ether: 'The app sent ETH out of your account.',
	tokens: 'The app reached the token contract, which this key was never given.',
	counter: 'The app pushed the counter past anything this page can count.'
};

export type KeyStatus = 'active' | 'revoked' | 'expired' | 'replaced';

const UNKNOWN_KEY: Record<Exclude<KeyStatus, 'expired'>, string> = {
	active: CHECKS[0].refusal,
	revoked: 'The owner revoked this key, so the account no longer knows it.',
	replaced: 'The account has a new owner. Every key the previous owner gave out stopped at once.'
};

/** Whether the account has an entry for the key that signed. An expired key keeps its entry. */
export const isOnRecord = ({ attempt, key }: Pick<Result, 'attempt' | 'key'>) =>
	attempt !== 'stranger' && key !== 'revoked' && key !== 'replaced';

/** Two checks compare the message with the key's entry, and find an empty one if it has none. */
export const comparesWithNothing = (
	result: Pick<Result, 'attempt' | 'key'>,
	check: CheckIndex
): check is 2 | 6 => !isOnRecord(result) && (check === 2 || check === 6);

export type Verdict = {
	/** `breached` is an attack that worked because its check was removed. */
	state: 'allowed' | 'blocked' | 'breached' | 'failed';
	title: string;
	reason: string;
};

export type Result = {
	attempt: AttemptId;
	outcome: 'executed' | 'reverted' | 'refused-by-account' | 'refused-by-entry-point';
	/** The check that refused it, when the account did. */
	refusedAt: CheckIndex | null;
	/** The first check that would have refused it, had the visitor not taken it out. */
	hole: CheckIndex | null;
	/** The page undoes this, so the next attempt finds the account as it was. */
	damage: Damage | null;
	/** The account's counter before and after. */
	counterBefore: number;
	counter: number;
	/** State of the key when the operation was sent. */
	key: KeyStatus;
	/** What the EntryPoint said when it refused. */
	error: string | null;
};

export function describe(result: Result): Verdict {
	const { attempt, outcome, hole, error } = result;
	const known = attempt === 'custom' ? null : ATTEMPTS[attempt];
	switch (outcome) {
		case 'executed':
			if (hole === null) {
				return {
					state: 'allowed',
					title: 'Allowed',
					reason:
						known?.through ??
						'The bytes are different, but they still ask for the one thing this key may do.'
				};
			}
			return {
				state: 'breached',
				title: 'It got through',
				reason:
					attempt === 'addOne'
						? 'This key should no longer work, but the checks that would have stopped it are gone.'
						: (known?.through ?? whatItDid(result))
			};
		case 'reverted':
			return {
				state: 'failed',
				title: 'Let in, then failed',
				reason: known?.fails
					? known.through
					: 'The account let it in, but the call itself failed. A live network would still have charged the fee.'
			};
		case 'refused-by-entry-point':
			return {
				state: 'blocked',
				title: 'Blocked',
				reason: error?.startsWith('AA22')
					? 'The account recognised the key and reported when it expires. The EntryPoint saw that the time had passed.'
					: `The account had no objection. The EntryPoint refused it with “${error}”.`
			};
		case 'refused-by-account':
			return { state: 'blocked', title: 'Blocked', reason: whyRefused(result) };
	}
}

const NO_MATCH: Record<2 | 6, string> = {
	2: 'The account has nothing on record for this key, so the target does not match.',
	6: 'The account has nothing on record for this key, so the function does not match.'
};

function whyRefused(result: Result): string {
	const { attempt, key, refusedAt } = result;
	if (refusedAt === null) return '';
	if (refusedAt === 0 && attempt !== 'stranger') {
		return UNKNOWN_KEY[key === 'expired' ? 'active' : key];
	}
	const known = attempt === 'custom' ? null : ATTEMPTS[attempt];
	const refusal = comparesWithNothing(result, refusedAt) ? NO_MATCH[refusedAt] : null;
	if (known?.check === refusedAt) return refusal ?? known.blocked;
	return (known ? 'Another check caught it. ' : '') + (refusal ?? CHECKS[refusedAt].refusal);
}

function whatItDid({ damage, counter, counterBefore }: Result): string {
	if (damage) return DAMAGE[damage];
	if (counter === counterBefore)
		return 'The account obeyed, but your counter, keys and balance are as they were.';
	return `The app moved the counter from ${showCount(counterBefore)} to ${showCount(counter)}.`;
}

/** A counter can hold 78 digits, which no layout does. A shortened one says so. */
export const showCount = (count: number) =>
	count < 1e12 ? String(count) : `≈${count.toExponential(1).replace('e+', 'e')}`;
