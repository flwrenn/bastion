import {
	createPublicClient,
	createWalletClient,
	custom,
	http,
	type Account,
	type Chain,
	type Transport,
	type WalletClient
} from 'viem';
import { sepolia } from 'viem/chains';
import type { InstalledWallet } from './installedWallets.svelte';
import { codeOf, Connection, LeftWallet } from './walletConnection';

export const publicClient = createPublicClient({
	chain: sepolia,
	transport: http()
});

const REJECTED = 4001;
const WRONG_NETWORK = 'Please switch to the Sepolia network.';

/** What the page shows of the visitor's wallet. {@link Connection} talks to the extension. */
export class WalletState {
	address = $state<`0x${string}` | null>(null);
	chainId = $state<number | null>(null);
	client = $state<WalletClient<Transport, Chain, Account> | null>(null);
	error = $state<string | null>(null);
	/** The extension in use, once it has shared an account on Sepolia. */
	selected = $state.raw<InstalledWallet | null>(null);
	/** The extension that is waiting for the visitor to answer. */
	pending = $state.raw<InstalledWallet | null>(null);

	#connection: Connection | null = null;

	get connected() {
		return this.address !== null;
	}

	get correctChain() {
		return this.chainId === sepolia.id;
	}

	get chainName() {
		if (this.correctChain) return 'Sepolia';
		if (this.chainId !== null) return `Chain ${this.chainId}`;
		return null;
	}

	/** Leave the current extension, if any, and connect to this one on Sepolia. */
	async connect(wallet: InstalledWallet) {
		// Asking twice makes some extensions refuse the second request, and the first still stands.
		if (this.pending?.id === wallet.id) return;
		this.disconnect();
		const connection = new Connection(wallet, () => this.#sync());
		this.#connection = connection;

		await this.#waitFor(connection, async () => {
			if (await connection.requestAccount()) {
				await connection.moveToSepolia();
				// The visitor may have changed account while the network prompt was open.
				await connection.readAccount();
				if (connection.chainId.value !== sepolia.id) throw new Error(WRONG_NETWORK);
			}
			if (!connection.account.value) throw new Error('No account selected.');
			this.selected = wallet;
			this.#sync();
		}).catch((error) => {
			this.disconnect();
			this.error = messageOf(error, 'Failed to connect wallet');
		});
	}

	/** Ask the connected extension to come back to Sepolia. It stays connected if declined. */
	async switchNetwork() {
		const connection = this.#connection;
		if (!connection || this.pending) return;
		await this.#waitFor(connection, () => connection.moveToSepolia()).catch(() => {});
		if (connection !== this.#connection) return;
		this.#sync();
		if (!this.correctChain) this.error = WRONG_NETWORK;
	}

	/**
	 * Open the extension's own account list. Without this, an extension that has approved
	 * the site before keeps returning the same account.
	 */
	async changeAccount() {
		const connection = this.#connection;
		if (!connection || this.pending) return;
		await this.#waitFor(connection, async () => {
			await connection.ask((provider) =>
				provider.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] })
			);
			await connection.readAccount();
			this.#sync();
		}).catch((error) => {
			if (codeOf(error) === REJECTED) return;
			this.error = `${connection.wallet.name} can’t change the account from here. Change it in the extension.`;
		});
	}

	disconnect() {
		this.#connection?.close();
		this.#connection = null;
		this.address = null;
		this.chainId = null;
		this.client = null;
		this.error = null;
		this.selected = null;
		this.pending = null;
	}

	/** Show the extension as pending during a task. Ends quietly if the visitor leaves it. */
	async #waitFor(connection: Connection, task: () => Promise<unknown>): Promise<void> {
		this.error = null;
		this.pending = connection.wallet;
		try {
			await task();
		} catch (error) {
			if (!(error instanceof LeftWallet)) throw error;
		} finally {
			if (connection === this.#connection) this.pending = null;
		}
	}

	/** Bring the page in line with what the extension last said. */
	#sync() {
		const connection = this.#connection;
		if (!connection || !this.selected) return;
		const account = connection.account.value;
		if (!account) return this.disconnect();
		if (account !== this.address) {
			this.address = account;
			this.client = createWalletClient({
				account,
				chain: sepolia,
				transport: custom(connection.wallet.provider)
			});
		}

		const wasOnSepolia = this.correctChain;
		this.chainId = connection.chainId.value;
		if (this.correctChain && this.error === WRONG_NETWORK) this.error = null;
		if (wasOnSepolia && !this.correctChain) void this.switchNetwork();
	}
}

/** Extensions often reject with a plain object rather than an Error. */
function messageOf(error: unknown, fallback: string): string {
	const message = (error as { message?: unknown } | null)?.message;
	return typeof message === 'string' && message ? message : fallback;
}

export const wallet = new WalletState();
