/**
 * The scene the playground acts out: one owner, one account, one app holding a
 * temporary key. Every key is generated here and never leaves the page.
 */

import {
	encodeFunctionData,
	isAddressEqual,
	parseEther,
	type Address,
	type Hex,
	type LocalAccount
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { allowedCall, attacks, INCREMENT } from '$lib/chain/attacks';
import {
	LocalChain,
	type ChainEvent,
	type Contracts,
	type Operation
} from '$lib/chain/local-chain';
import { artifacts } from '$lib/contracts/artifacts';
import { CounterAbi } from '$lib/contracts/Counter';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import type { AttemptId, Damage, KeyStatus, KnownAttempt, Result } from './attempts';
import type { CheckIndex } from './checks';

export const KEY_LIFETIME = 60 * 60;

/** Everything the page needs to show one finished operation. */
export type Run = Result & {
	callData: Hex;
	/** Line of SmartAccount.sol that settled it. */
	line: number;
	/** How many checks ran before it was settled. */
	checksRun: number;
	/** As the EntryPoint reports it, or null when the operation was refused. */
	gasUsed: number | null;
	/** Real time from signing to verdict, in milliseconds. */
	duration: number;
	/** Local block that includes it, or null when it was refused. */
	blockNumber: number | null;
};

/** The ready-made messages. A stranger signs the same bytes as the allowed call. */
function messages(contracts: Contracts): Record<KnownAttempt, Hex> {
	const built = Object.entries(attacks).map(([name, build]) => [name, build(contracts)]);
	const addOne = allowedCall(contracts);
	return { addOne, stranger: addOne, ...Object.fromEntries(built) };
}

/** The damage an event tells of. Other accounts exist too, so where it comes from counts. */
function damageIn({ address, name, args }: ChainEvent, account: Address, token: Address) {
	if (isAddressEqual(address, token)) return 'tokens';
	if (!isAddressEqual(address, account)) return null;
	switch (name) {
		case 'OwnershipTransferred':
			// Handing the account to its own owner still cuts off every key.
			return args.previousOwner === args.newOwner ? 'lostKey' : 'owner';
		case 'SessionKeyAdded':
			return 'newKey';
		case 'SessionKeyRevoked':
			return 'lostKey';
		default:
			return null;
	}
}

function damageOf({ events, spent, sender }: Operation, token: Address): Damage | null {
	for (const event of events) {
		const damage = damageIn(event, sender, token);
		if (damage) return damage;
	}
	return spent === 0n ? null : 'ether';
}

const newAccount = () => privateKeyToAccount(generatePrivateKey());

export class World {
	readonly chain: LocalChain;
	readonly account: Address;
	readonly #messages: Record<KnownAttempt, Hex>;
	#owner: LocalAccount;
	#key: LocalAccount = newAccount();
	#stranger = newAccount();
	#keyStatus: Exclude<KeyStatus, 'expired'> = 'active';
	#keyExpiresAt = 0;

	private constructor(chain: LocalChain, account: Address, owner: LocalAccount) {
		this.chain = chain;
		this.account = account;
		this.#owner = owner;
		this.#messages = messages(chain.contracts);
	}

	/** Deploy an account holding 1 ETH and hand the app a key for `Counter.increment()`. */
	static async create(): Promise<World> {
		const chain = await LocalChain.create();
		const owner = newAccount();
		const account = await chain.accountAddress(owner.address);
		const world = new World(chain, account, owner);
		await world.#asOwner(
			encodeFunctionData({
				abi: SmartAccountAbi,
				functionName: 'execute',
				args: [account, 0n, '0x']
			}),
			owner.address
		);
		await chain.fund(account, parseEther('1'));
		await world.issueKey();
		return world;
	}

	get keyStatus(): KeyStatus {
		if (this.#keyStatus !== 'active') return this.#keyStatus;
		return this.chain.time > this.#keyExpiresAt ? 'expired' : 'active';
	}

	/** Seconds left on the key, by the chain's clock. */
	get keyTimeLeft(): number {
		return Math.max(0, this.#keyExpiresAt - this.chain.time);
	}

	/** Address of the app's key, as the account knows it. */
	get appKey(): Address {
		return this.#key.address;
	}

	get allowedCall(): Hex {
		return this.#messages.addOne;
	}

	/** Which attempt a message is, when the app's own key signs it. */
	identify(callData: Hex): AttemptId {
		const known = Object.entries(this.#messages).find(([, message]) => message === callData);
		return (known?.[0] as KnownAttempt | undefined) ?? 'custom';
	}

	/** Send a ready-made attempt, or any message: a new one, or one from an earlier run. */
	async attempt(message: KnownAttempt | Pick<Run, 'attempt' | 'callData'>): Promise<Run> {
		const { attempt, callData } =
			typeof message === 'string'
				? { attempt: message, callData: this.#messages[message] }
				: message;
		const { chain, account } = this;
		const key = this.keyStatus;
		const signer = attempt === 'stranger' ? this.#stranger : this.#key;
		const counterBefore = Number(await chain.counterOf(account));

		const started = performance.now();
		let damage: Damage | null = null;
		const operation = await chain.send({
			signer,
			account,
			callData,
			// Whatever the app breaks is mended, or the owner could lose the account for good.
			undo: async (operation, read) => {
				damage = damageOf(operation, chain.contracts.faucetToken);
				const count = await read({
					address: chain.contracts.counter,
					abi: CounterAbi,
					functionName: 'getCount',
					args: [account]
				});
				// At its limit the counter refuses even the allowed call. That call may take it
				// past what the page can count, but an attack may not.
				const attacked = operation.validation.waived.length > 0;
				if (attacked && count > Number.MAX_SAFE_INTEGER) damage ??= 'counter';
				return damage !== null;
			}
		});
		const duration = performance.now() - started;

		return {
			attempt,
			callData,
			key,
			...settle(operation, chain.checks),
			damage,
			gasUsed: operation.gasUsed === null ? null : Number(operation.gasUsed),
			duration,
			blockNumber: operation.blockNumber === null ? null : Number(operation.blockNumber),
			counterBefore,
			counter: Number(await chain.counterOf(account))
		};
	}

	/** Give the app a fresh key, with the current owner's signature. */
	async issueKey(): Promise<void> {
		const key = newAccount();
		const { chain } = this;
		const expiresAt = chain.time + KEY_LIFETIME;
		await this.#asOwner(
			encodeFunctionData({
				abi: SmartAccountAbi,
				functionName: 'registerSessionKey',
				args: [key.address, chain.contracts.counter, INCREMENT, chain.time - 1, expiresAt]
			})
		);
		this.#key = key;
		this.#keyExpiresAt = expiresAt;
		this.#keyStatus = 'active';
	}

	/** Does nothing when the key is already gone, as after a second click. */
	async revokeKey(): Promise<void> {
		if (this.#keyStatus !== 'active') return;
		await this.#asOwner(
			encodeFunctionData({
				abi: SmartAccountAbi,
				functionName: 'revokeSessionKey',
				args: [this.#key.address]
			})
		);
		this.#keyStatus = 'revoked';
	}

	/** Hand the account to a new owner, which cuts off every key the old one issued. */
	async changeOwner(): Promise<void> {
		const next = newAccount();
		await this.#asOwner(
			encodeFunctionData({
				abi: SmartAccountAbi,
				functionName: 'transferOwnership',
				args: [next.address]
			})
		);
		this.#owner = next;
		this.#keyStatus = 'replaced';
	}

	async #asOwner(callData: Hex, deployFor?: Address): Promise<void> {
		const { chain, account } = this;
		const { outcome } = await chain.send({ signer: this.#owner, account, callData, deployFor });
		if (outcome.status !== 'executed') {
			throw new Error(`The owner's operation was not executed: ${JSON.stringify(outcome)}`);
		}
	}
}

function settle(
	{ outcome, validation }: Operation,
	checks: number[]
): Pick<Run, 'outcome' | 'refusedAt' | 'hole' | 'error' | 'line' | 'checksRun'> {
	const line = validation.decidedAt;
	if (line === null) throw new Error('The account settled the operation outside its validation');
	const checksRun = checks.filter((check) => validation.path.includes(check)).length;
	const [waived] = validation.waived;
	const hole = waived === undefined ? null : (checks.indexOf(waived) as CheckIndex);
	const common = { hole, line, checksRun };
	if (outcome.status !== 'refused') {
		return { ...common, outcome: outcome.status, refusedAt: null, error: null };
	}
	const { by, error } = outcome;
	if (by === 'entryPoint') {
		return { ...common, outcome: 'refused-by-entry-point', refusedAt: null, error };
	}
	// The last check to run is the one whose body returned the refusal.
	const refusedAt = (checksRun - 1) as CheckIndex;
	return { ...common, outcome: 'refused-by-account', refusedAt, error };
}

/** `_validateSessionKey` as written, with the number of its first line. */
export function validationSource(): { firstLine: number; lines: string[] } {
	const lines = artifacts.smartAccount.source.split('\n');
	const start = lines.findIndex((line) => line.includes('function _validateSessionKey('));
	const end = lines.indexOf('    }', start);
	return {
		firstLine: start + 1,
		lines: lines.slice(start, end + 1).map((line) => line.replace(/^ {4}/, ''))
	};
}
