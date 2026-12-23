/**
 * An Ethereum chain that lives in the page.
 *
 * It runs the canonical EntryPoint v0.7 bytecode and this repository's compiled
 * contracts in an in-memory EVM, so a visitor can drive the real account without a
 * wallet, a node or a bundler. Each operation that is included mines one block.
 *
 * Fees are zero here: accounts need no deposit and there is no paymaster.
 */

import { createCustomCommon, Hardfork, Mainnet, type CustomCrypto } from '@ethereumjs/common';
import { createEVM, type EVM, type EVMResult } from '@ethereumjs/evm';
import {
	bytesToHex,
	createAccount,
	createAddressFromString,
	hexToBytes,
	type Address as EvmAddress
} from '@ethereumjs/util';
import {
	decodeErrorResult,
	decodeEventLog,
	decodeFunctionResult,
	encodeDeployData,
	encodeFunctionData,
	parseEther,
	type Abi,
	type Address,
	type ContractFunctionArgs,
	type ContractFunctionName,
	type ContractFunctionReturnType,
	type Hex,
	type LocalAccount
} from 'viem';
import {
	entryPoint07Abi,
	entryPoint07Address,
	getUserOperationHash,
	toPackedUserOperation,
	type UserOperation
} from 'viem/account-abstraction';
import { artifacts } from '$lib/contracts/artifacts';
import { CounterAbi } from '$lib/contracts/Counter';
import { FaucetTokenAbi } from '$lib/contracts/FaucetToken';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import { SmartAccountFactoryAbi } from '$lib/contracts/SmartAccountFactory';
import { entryPointCode, senderCreatorAddress, senderCreatorCode } from './canonical';
import { mapSource, type SourceSpan } from './source-map';

/** Sepolia's chain ID, which every operation hash commits to. */
export const CHAIN_ID = 11155111;

const DEPLOYER = createAddressFromString('0x00000000000000000000000000000000000de901');
const BUNDLER = createAddressFromString('0x00000000000000000000000000000000000b0d1e');
const BLOCK_GAS_LIMIT = 30_000_000n;
const SECONDS_PER_BLOCK = 12;

/**
 * Checks proofs about blobs, which this chain has none of, so every proof is refused.
 * Without it the EVM throws when a message calls the contract at 0x0a.
 */
const NO_BLOBS = { verifyProof: () => false } as unknown as CustomCrypto['kzg'];

const JUMP = 0x56;
const JUMPI = 0x57;
const PUSH2 = 0x61;

const EVENT_ABI = [...entryPoint07Abi, ...SmartAccountAbi, ...FaucetTokenAbi] as const;

export type Contracts = {
	entryPoint: Address;
	factory: Address;
	/** The SmartAccount code behind every proxy. */
	implementation: Address;
	counter: Address;
	faucetToken: Address;
};

export type ChainEvent = { address: Address; name: string; args: Record<string, unknown> };

/** What the account's own validation did, in lines of SmartAccount.sol. */
export type Validation = {
	/** Lines of the validation functions that ran, in order, each listed once. */
	path: number[];
	/** Lines of removed checks that would have refused the operation, in order. */
	waived: number[];
	/** The `return` that settled it. Null only if validation never reached one. */
	decidedAt: number | null;
};

export type Outcome =
	/** Validated and executed. */
	| { status: 'executed' }
	/** Validated and included, but the call itself reverted. The nonce is spent. */
	| { status: 'reverted'; revertData: Hex }
	/** Never included. A bundler drops an operation that fails like this. */
	| { status: 'refused'; by: 'account' | 'entryPoint'; error: string };

export type Operation = {
	hash: Hex;
	sender: Address;
	signer: Address;
	nonce: bigint;
	callData: Hex;
	outcome: Outcome;
	validation: Validation;
	events: ChainEvent[];
	/** Gas the EntryPoint charged for, as its event reports it. Null when it was refused. */
	gasUsed: bigint | null;
	/** Wei that left the account. */
	spent: bigint;
	/** Block that included it, or null when it was refused. */
	blockNumber: bigint | null;
	/** Chain time when it was sent, in unix seconds. */
	timestamp: number;
};

export type SendParameters = {
	signer: LocalAccount;
	account: Address;
	callData: Hex;
	/** Set on the first operation: the EntryPoint deploys the account for this owner. */
	deployFor?: Address;
	/**
	 * Asked once the operation is done, with a way to read what it left behind. When it
	 * says true, the state goes back to what it was before. The clock and the block number
	 * still move on.
	 */
	undo?: (operation: Operation, read: LocalChain['read']) => Promise<boolean>;
};

/** What the account's validation does while it runs. */
type Trace = {
	spans: SourceSpan[];
	waived: number[];
	/** How deep in the call stack it runs, once it has begun. */
	depth: number | null;
};

export class LocalChain {
	readonly contracts: Contracts;
	#evm: EVM;
	#time: number;
	#blockNumber = 0n;
	#code: Uint8Array;
	#spans: Map<number, SourceSpan>;
	/** Lines of SmartAccount.sol that hold the two validation functions. */
	#validationLines: Set<number>;
	#trace: Trace | null = null;
	/** Where the body of each removed check began, which runs only when its condition holds. */
	#removed = new Map<number, number>();
	/** Calls share one EVM and one trace, so they run one at a time. */
	#queue: Promise<unknown> = Promise.resolve();

	private constructor(
		evm: EVM,
		contracts: Contracts,
		implementationCode: Uint8Array,
		time: number
	) {
		this.#evm = evm;
		this.contracts = contracts;
		this.#time = time;
		this.#code = implementationCode;
		this.#spans = mapSource({ code: implementationCode, ...artifacts.smartAccount });
		this.#validationLines = functionLines('_validateSignature', '_validateSessionKey');

		const implementation = contracts.implementation.toLowerCase();
		evm.events.on('step', (step, resume) => {
			const trace = this.#trace;
			if (trace?.depth != null && step.depth < trace.depth) {
				// The account has answered. A call it goes on to make may validate again,
				// and that answer would be about another message.
				this.#trace = null;
			} else if (trace && step.codeAddress?.toString() === implementation) {
				// `codeAddress` is unset while a constructor runs.
				const span = this.#spans.get(step.pc);
				if (span && this.#validationLines.has(span.line)) {
					trace.spans.push(span);
					trace.depth ??= step.depth;
				}
				const waived = this.#removed.get(step.pc);
				if (waived !== undefined) trace.waived.push(waived);
			}
			resume?.();
		});
	}

	/** Boot a chain with the EntryPoint, the factory and the demo contracts installed. */
	static async create(time = Math.floor(Date.now() / 1000)): Promise<LocalChain> {
		const evm = await createEVM({
			common: createCustomCommon({ chainId: CHAIN_ID }, Mainnet, {
				hardfork: Hardfork.Prague,
				customCrypto: { kzg: NO_BLOBS }
			})
		});
		const state = evm.stateManager;
		for (const caller of [DEPLOYER, BUNDLER]) {
			await state.putAccount(caller, createAccount({ balance: parseEther('1000') }));
		}
		for (const [address, code] of [
			[entryPoint07Address, entryPointCode],
			[senderCreatorAddress, senderCreatorCode]
		] as const) {
			await state.putCode(createAddressFromString(address), hexToBytes(code));
		}

		const deploy = async (data: Hex): Promise<Address> => {
			const { createdAddress, execResult } = await evm.runCall({
				caller: DEPLOYER,
				data: hexToBytes(data),
				gasLimit: BLOCK_GAS_LIMIT,
				block: blockAt(0n, time)
			});
			if (execResult.exceptionError || !createdAddress) {
				throw new Error(`Local deployment failed: ${execResult.exceptionError?.error}`);
			}
			return createdAddress.toString() as Address;
		};

		const { creationCode } = artifacts;
		const factory = await deploy(
			encodeDeployData({
				abi: SmartAccountFactoryAbi,
				bytecode: creationCode.factory as Hex,
				args: [entryPoint07Address]
			})
		);
		const counter = await deploy(creationCode.counter as Hex);
		const faucetToken = await deploy(creationCode.faucetToken as Hex);

		const { execResult } = await evm.runCall({
			caller: BUNDLER,
			to: createAddressFromString(factory),
			data: hexToBytes(
				encodeFunctionData({ abi: SmartAccountFactoryAbi, functionName: 'accountImplementation' })
			),
			gasLimit: BLOCK_GAS_LIMIT
		});
		const implementation = decodeFunctionResult({
			abi: SmartAccountFactoryAbi,
			functionName: 'accountImplementation',
			data: bytesToHex(execResult.returnValue)
		});

		return new LocalChain(
			evm,
			{ entryPoint: entryPoint07Address, factory, implementation, counter, faucetToken },
			await state.getCode(createAddressFromString(implementation)),
			time
		);
	}

	/** Chain time in unix seconds. */
	get time(): number {
		return this.#time;
	}

	get blockNumber(): bigint {
		return this.#blockNumber;
	}

	/** Move the chain's clock forward, once everything already asked of it is done. */
	advanceTime(seconds: number): Promise<void> {
		if (seconds < 0) throw new RangeError('Chain time only moves forward');
		return this.#exclusive(async () => {
			this.#time += seconds;
		});
	}

	/** Lines of SmartAccount.sol holding the checks a session key must pass, in order. */
	get checks(): number[] {
		return [...this.#checkBodies().keys()];
	}

	/**
	 * Run the account without some of its session-key checks, to see what each one stops.
	 * Replaces the previous selection, so an empty list restores the real contract.
	 *
	 * The condition still runs. Only the `if` body is blanked, with a jump to its end.
	 */
	async removeChecks(lines: number[]): Promise<void> {
		const bodies = this.#checkBodies();
		const patched = this.#code.slice();
		const removed = new Map<number, number>();
		for (const line of lines) {
			const body = bodies.get(line);
			if (!body) throw new Error(`SmartAccount.sol:${line} is not a session-key check`);
			patched.set([PUSH2, body.end >> 8, body.end & 0xff, JUMP], body.start);
			removed.set(body.start, line);
		}
		await this.#exclusive(async () => {
			await this.#evm.stateManager.putCode(
				createAddressFromString(this.contracts.implementation),
				patched
			);
			this.#removed = removed;
		});
	}

	/**
	 * Bytecode range of each `if` body in `_validateSessionKey`, by line. solc ends an
	 * `if` condition with PUSH2 <end>, JUMPI and puts the body right after it.
	 */
	#checkBodies(): Map<number, { start: number; end: number }> {
		const lines = functionLines('_validateSessionKey');
		const code = this.#code;
		const bodies: [number, { start: number; end: number }][] = [];
		for (const [pc, { line, text }] of this.#spans) {
			// An `||` inside the condition has its own jump, mapped to the condition alone.
			if (!lines.has(line) || !text.startsWith('if (')) continue;
			if (code[pc] !== JUMPI || code[pc - 3] !== PUSH2) continue;
			bodies.push([line, { start: pc + 1, end: (code[pc - 2] << 8) | code[pc - 1] }]);
		}
		return new Map(bodies.sort(([a], [b]) => a - b));
	}

	/** Address the factory gives this owner's account, before or after it is deployed. */
	accountAddress(owner: Address): Promise<Address> {
		return this.read({
			address: this.contracts.factory,
			abi: SmartAccountFactoryAbi,
			functionName: 'getAddress',
			args: [owner, 0n]
		});
	}

	counterOf(account: Address): Promise<bigint> {
		return this.read({
			address: this.contracts.counter,
			abi: CounterAbi,
			functionName: 'getCount',
			args: [account]
		});
	}

	balanceOf(address: Address): Promise<bigint> {
		return this.#exclusive(() => this.#balanceOf(address));
	}

	/** {@link balanceOf}, for callers that already hold the chain. */
	async #balanceOf(address: Address): Promise<bigint> {
		const account = await this.#evm.stateManager.getAccount(createAddressFromString(address));
		return account?.balance ?? 0n;
	}

	/** Give an address test ether. */
	async fund(address: Address, value: bigint): Promise<void> {
		await this.#exclusive(() => this.#call(createAddressFromString(address), '0x', value));
	}

	async read<
		const abi extends Abi,
		name extends ContractFunctionName<abi, 'view' | 'pure'>,
		const args extends ContractFunctionArgs<abi, 'view' | 'pure', name>
	>(parameters: {
		address: Address;
		abi: abi;
		functionName: name;
		args?: args;
	}): Promise<ContractFunctionReturnType<abi, 'view' | 'pure', name, args>> {
		return this.#exclusive(() => this.#read(parameters));
	}

	/** {@link read}, for callers that already hold the chain. */
	async #read<
		const abi extends Abi,
		name extends ContractFunctionName<abi, 'view' | 'pure'>,
		const args extends ContractFunctionArgs<abi, 'view' | 'pure', name>
	>(parameters: {
		address: Address;
		abi: abi;
		functionName: name;
		args?: args;
	}): Promise<ContractFunctionReturnType<abi, 'view' | 'pure', name, args>> {
		const { address, ...call } = parameters;
		const data = encodeFunctionData(call as Parameters<typeof encodeFunctionData>[0]);
		const { execResult } = await this.#call(createAddressFromString(address), data);
		if (execResult.exceptionError) {
			throw new Error(
				`Reading ${String(call.functionName)} failed: ${execResult.exceptionError.error}`
			);
		}
		return decodeFunctionResult({
			...call,
			data: bytesToHex(execResult.returnValue)
		} as Parameters<typeof decodeFunctionResult>[0]) as ContractFunctionReturnType<
			abi,
			'view' | 'pure',
			name,
			args
		>;
	}

	/** Sign an operation and put it through `EntryPoint.handleOps`, as a bundler would. */
	send(parameters: SendParameters): Promise<Operation> {
		// The nonce has to stay current until the EntryPoint checks it.
		return this.#exclusive(async () => {
			const { stateManager } = this.#evm;
			await stateManager.checkpoint();
			let undo = true;
			try {
				const operation = await this.#send(parameters);
				undo =
					(await parameters.undo?.(operation, (parameters) => this.#read(parameters))) ?? false;
				return operation;
			} finally {
				await (undo ? stateManager.revert() : stateManager.commit());
			}
		});
	}

	async #send({ signer, account, callData, deployFor }: SendParameters): Promise<Operation> {
		const nonce = await this.#read({
			address: this.contracts.entryPoint,
			abi: entryPoint07Abi,
			functionName: 'getNonce',
			args: [account, 0n]
		});
		const unsigned: UserOperation<'0.7'> = {
			sender: account,
			nonce,
			callData,
			// The EntryPoint charges a tenth of whatever is left of this, so it stays near the need.
			callGasLimit: 200_000n,
			verificationGasLimit: 1_000_000n,
			preVerificationGas: 50_000n,
			maxFeePerGas: 0n,
			maxPriorityFeePerGas: 0n,
			signature: '0x',
			...(deployFor && {
				factory: this.contracts.factory,
				factoryData: encodeFunctionData({
					abi: SmartAccountFactoryAbi,
					functionName: 'createAccount',
					args: [deployFor, 0n]
				})
			})
		};
		const hash = getUserOperationHash({
			userOperation: unsigned,
			entryPointAddress: this.contracts.entryPoint,
			entryPointVersion: '0.7',
			chainId: CHAIN_ID
		});
		const signature = await signer.signMessage({ message: { raw: hash } });
		const handleOps = encodeFunctionData({
			abi: entryPoint07Abi,
			functionName: 'handleOps',
			args: [[toPackedUserOperation({ ...unsigned, signature })], BUNDLER.toString() as Address]
		});

		const timestamp = this.#time;
		const balance = await this.#balanceOf(account);
		const trace: Trace = { spans: [], waived: [], depth: null };
		this.#trace = trace;
		let result: EVMResult;
		try {
			result = await this.#call(createAddressFromString(this.contracts.entryPoint), handleOps);
		} finally {
			this.#trace = null;
		}

		const { execResult } = result;
		const events = decodeEvents(execResult.logs ?? []);
		const outcome = execResult.exceptionError
			? refusal(bytesToHex(execResult.returnValue))
			: inclusion(events);
		if (outcome.status !== 'refused') {
			this.#blockNumber += 1n;
			this.#time += SECONDS_PER_BLOCK;
		}

		return {
			hash,
			sender: account,
			signer: signer.address,
			nonce,
			callData,
			outcome,
			validation: summarise(trace),
			events,
			gasUsed: chargedGas(events),
			spent: balance - (await this.#balanceOf(account)),
			blockNumber: outcome.status === 'refused' ? null : this.#blockNumber,
			timestamp
		};
	}

	/** Run one transaction from the bundler. */
	async #call(to: EvmAddress, data: Hex, value = 0n): Promise<EVMResult> {
		const { journal, stateManager, precompiles } = this.#evm;
		// `runCall` runs a message, not a transaction. Left alone, storage that one operation
		// touched stays cheap for the next, and the EntryPoint charges too little gas.
		await journal.cleanup();
		stateManager.originalStorageCache.clear();
		for (const warm of [...precompiles.keys(), BUNDLER.toString(), to.toString()]) {
			journal.addAlwaysWarmAddress(warm);
		}
		return this.#evm.runCall({
			caller: BUNDLER,
			to,
			value,
			data: hexToBytes(data),
			gasLimit: BLOCK_GAS_LIMIT,
			block: blockAt(this.#blockNumber + 1n, this.#time)
		});
	}

	#exclusive<T>(task: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(task);
		this.#queue = run.catch(() => {});
		return run;
	}
}

function blockAt(number: bigint, time: number) {
	return {
		header: {
			number,
			coinbase: BUNDLER,
			timestamp: BigInt(time),
			difficulty: 0n,
			prevRandao: new Uint8Array(32),
			gasLimit: BLOCK_GAS_LIMIT,
			baseFeePerGas: 0n,
			getBlobGasPrice: () => 0n
		}
	};
}

function decodeEvents(logs: [Uint8Array, Uint8Array[], Uint8Array][]): ChainEvent[] {
	return logs.flatMap(([address, topics, data]) => {
		try {
			const { eventName, args } = decodeEventLog({
				abi: EVENT_ABI,
				topics: topics.map((topic) => bytesToHex(topic)) as [Hex, ...Hex[]],
				data: bytesToHex(data)
			});
			return [
				{
					address: bytesToHex(address) as Address,
					name: eventName,
					args: (args ?? {}) as Record<string, unknown>
				}
			];
		} catch {
			// The proxy's own `Upgraded` event is not in any ABI the page uses.
			return [];
		}
	});
}

function chargedGas(events: ChainEvent[]): bigint | null {
	const result = events.find((event) => event.name === 'UserOperationEvent');
	return (result?.args.actualGasUsed as bigint | undefined) ?? null;
}

function inclusion(events: ChainEvent[]): Outcome {
	const result = events.find((event) => event.name === 'UserOperationEvent');
	if (result?.args.success) return { status: 'executed' };
	const revert = events.find((event) => event.name === 'UserOperationRevertReason');
	return { status: 'reverted', revertData: (revert?.args.revertReason as Hex) ?? '0x' };
}

function refusal(returnData: Hex): Outcome {
	const { errorName, args } = decodeErrorResult({ abi: entryPoint07Abi, data: returnData });
	const error = errorName === 'FailedOp' ? args[1] : errorName;
	// AA24 reports the account's verdict. Every other code is the EntryPoint's own check,
	// including AA22, the time window the account handed back for it to enforce.
	return { status: 'refused', by: error.startsWith('AA24') ? 'account' : 'entryPoint', error };
}

function summarise({ spans, waived }: Trace): Validation {
	const path = new Set<number>();
	let decidedAt: number | null = null;
	for (const { line, text } of spans) {
		if (text.startsWith('function')) continue;
		path.add(line);
		// Control passes back through this delegating return after the callee has decided.
		if (text.startsWith('return ') && !text.startsWith('return _validateSessionKey')) {
			decidedAt = line;
		}
	}
	return { path: [...path], waived, decidedAt };
}

/** Line numbers that the named functions of SmartAccount.sol span. */
function functionLines(...names: string[]): Set<number> {
	const lines = artifacts.smartAccount.source.split('\n');
	const found = new Set<number>();
	for (const name of names) {
		const start = lines.findIndex((line) => line.includes(`function ${name}(`));
		const end = lines.indexOf('    }', start);
		if (start < 0 || end < 0) throw new Error(`SmartAccount.sol has no function ${name}`);
		for (let i = start; i <= end; i++) found.add(i + 1);
	}
	return found;
}
