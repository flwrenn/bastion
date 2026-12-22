/** What a visitor can make the app try, and how to describe what came of it. */

import type { AttackName } from '$lib/chain/attacks';
import { CHECKS, type CheckIndex } from './checks';

export type AttemptId = 'addOne' | 'stranger' | AttackName;

export type Attempt = {
	label: string;
	/** Shown when the contract refuses it at `check`. */
	blocked: string;
	/** The check that stops it on the untouched contract. */
	check: CheckIndex;
	/** Shown when a removed check lets it through. */
	through: string;
	/** Shown when it is let in and then fails, if `through` does not say why. */
	failed?: string;
};

export const ATTEMPTS: Record<AttemptId, Attempt> = {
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
			'The checks after it read the decoy. Solidity followed the offset and ran “Set to 999”.'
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
			'The account agreed to send the money. The counter does not accept ETH, so the call failed, but a contract that does would have been paid.'
	},
	wrongContract: {
		label: 'Call another contract',
		blocked: 'The app asked the token faucet to mint tokens. The key only works on the counter.',
		check: 2,
		through: 'The app reached a contract it was never given.',
		failed: 'The app reached the faucet. It pays once an hour, so this second claim failed.'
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
			'The account passed on an empty call. The counter has nothing to run for one, so it failed. A live network would still have charged the fee.'
	},
	dirtyAddress: {
		label: 'Alter the padding',
		blocked: 'The address is right, but one spare byte before it is not zero.',
		check: 2,
		through:
			'The account accepted it, then Solidity refused to read the address. A live network would have charged the fee for nothing.'
	},
	stranger: {
		label: 'Use a stranger’s key',
		blocked: 'The same message, signed by a key the owner never registered.',
		check: 0,
		through: 'A key nobody registered was obeyed.'
	}
};

export const ATTEMPT_IDS = Object.keys(ATTEMPTS) as AttemptId[];

export type KeyStatus = 'active' | 'revoked' | 'expired' | 'replaced';

const UNKNOWN_KEY: Record<Exclude<KeyStatus, 'expired'>, string> = {
	active: CHECKS[0].refusal,
	revoked: 'The owner revoked this key, so the account no longer knows it.',
	replaced: 'The account has a new owner. Every key the previous owner gave out stopped at once.'
};

/** Whether the account has an entry for the key that signed. An expired key keeps its entry. */
export const isOnRecord = ({ attempt, key }: Pick<Result, 'attempt' | 'key'>) =>
	attempt !== 'stranger' && key !== 'revoked' && key !== 'replaced';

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
	/** State of the key when the operation was sent. */
	key: KeyStatus;
	/** What the EntryPoint said when it refused. */
	error: string | null;
};

export function describe({ attempt, outcome, refusedAt, key, error }: Result): Verdict {
	const { blocked, check, through, failed = through } = ATTEMPTS[attempt];
	switch (outcome) {
		case 'executed':
			if (attempt !== 'addOne')
				return { state: 'breached', title: 'It got through', reason: through };
			if (key === 'active') return { state: 'allowed', title: 'Allowed', reason: through };
			return {
				state: 'breached',
				title: 'It got through',
				reason:
					'This key should no longer work, but the checks that would have stopped it are gone.'
			};
		case 'reverted':
			return { state: 'failed', title: 'Let in, then failed', reason: failed };
		case 'refused-by-entry-point':
			return {
				state: 'blocked',
				title: 'Blocked',
				reason: error?.startsWith('AA22')
					? 'The account recognised the key and reported when it expires. The EntryPoint saw that the time had passed.'
					: `The account had no objection. The EntryPoint refused it with “${error}”.`
			};
		case 'refused-by-account': {
			let reason: string = blocked;
			if (refusedAt === 0 && attempt !== 'stranger') {
				reason = UNKNOWN_KEY[key === 'expired' ? 'active' : key];
			} else if (refusedAt !== null && refusedAt !== check) {
				reason = `Another check caught it. ${CHECKS[refusedAt].refusal}`;
			}
			return { state: 'blocked', title: 'Blocked', reason };
		}
	}
}
