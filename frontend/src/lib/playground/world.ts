/**
 * The scene the playground acts out: one owner, one account, one app holding a
 * temporary key. Every key is generated here and never leaves the page.
 */

import { encodeFunctionData, parseEther, type Address, type Hex, type LocalAccount } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { allowedCall, attacks, INCREMENT } from '$lib/chain/attacks';
import { LocalChain, type Operation } from '$lib/chain/local-chain';
import { artifacts } from '$lib/contracts/artifacts';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import type { AttemptId, KeyStatus, Result } from './attempts';
import type { CheckIndex } from './checks';

export const KEY_LIFETIME = 60 * 60;

/** Everything the page needs to show one finished operation. */
export type Run = {
	attempt: AttemptId;
	callData: Hex;
	outcome: Result['outcome'];
	refusedAt: CheckIndex | null;
	key: KeyStatus;
	/** What a live network would report, or null when the operation was included. */
	error: string | null;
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
	/** The account's counter afterwards. */
	counter: number;
};

const newAccount = () => privateKeyToAccount(generatePrivateKey());

export class World {
	readonly chain: LocalChain;
	readonly account: Address;
	#owner: LocalAccount;
	#key: LocalAccount = newAccount();
	#stranger = newAccount();
	#keyStatus: Exclude<KeyStatus, 'expired'> = 'active';
	#keyExpiresAt = 0;

	private constructor(chain: LocalChain, account: Address, owner: LocalAccount) {
		this.chain = chain;
		this.account = account;
		this.#owner = owner;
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

	get allowedCall(): Hex {
		return allowedCall(this.chain.contracts);
	}

	async attempt(attempt: AttemptId): Promise<Run> {
		const { chain, account } = this;
		const key = this.keyStatus;
		const signer = attempt === 'stranger' ? this.#stranger : this.#key;
		const callData =
			attempt === 'addOne' || attempt === 'stranger'
				? this.allowedCall
				: attacks[attempt]({
						contracts: chain.contracts,
						// A new one each time: the account refuses to register a key twice.
						accomplice: newAccount().address
					});

		const started = performance.now();
		const operation = await chain.send({ signer, account, callData });
		const duration = performance.now() - started;

		return {
			attempt,
			callData,
			key,
			...settle(operation, chain.checks),
			gasUsed: operation.gasUsed === null ? null : Number(operation.gasUsed),
			duration,
			blockNumber: operation.blockNumber === null ? null : Number(operation.blockNumber),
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
): Pick<Run, 'outcome' | 'refusedAt' | 'error' | 'line' | 'checksRun'> {
	const line = validation.decidedAt;
	if (line === null) throw new Error('The account settled the operation outside its validation');
	const checksRun = checks.filter((check) => validation.path.includes(check)).length;
	if (outcome.status !== 'refused') {
		return { outcome: outcome.status, refusedAt: null, error: null, line, checksRun };
	}
	const { by, error } = outcome;
	if (by === 'entryPoint') {
		return { outcome: 'refused-by-entry-point', refusedAt: null, error, line, checksRun };
	}
	// The last check to run is the one whose body returned the refusal.
	const refusedAt = (checksRun - 1) as CheckIndex;
	return { outcome: 'refused-by-account', refusedAt, error, line, checksRun };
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
