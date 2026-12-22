import {
	createPublicClient,
	createWalletClient,
	custom,
	http,
	numberToHex,
	type Account,
	type Chain,
	type EIP1193Provider,
	type Transport,
	type WalletClient
} from 'viem';
import { sepolia } from 'viem/chains';
import type { InstalledWallet } from './installedWallets.svelte';

const SEPOLIA_CHAIN_ID = sepolia.id;

export const publicClient = createPublicClient({
	chain: sepolia,
	transport: http()
});

const REJECTED = 4001;
const CHAIN_NOT_ADDED = 4902;
const WRONG_NETWORK = 'Please switch to the Sepolia network.';

export class WalletState {
	address = $state<`0x${string}` | null>(null);
	chainId = $state<number | null>(null);
	client = $state<WalletClient<Transport, Chain, Account> | null>(null);
	error = $state<string | null>(null);
	/** The extension the visitor picked. Every request goes to it, never to `window.ethereum`. */
	selected = $state.raw<InstalledWallet | null>(null);
	/** The extension that is waiting for the visitor to answer. */
	pending = $state.raw<InstalledWallet | null>(null);

	/** Id of the latest attempt, so picking another wallet drops the answer of the first. */
	#attempt = 0;
	/** Counts account changes the extension reports, which outrank an answer still on its way. */
	#accountEvents = 0;

	get connected() {
		return this.address !== null;
	}

	get correctChain() {
		return this.chainId === SEPOLIA_CHAIN_ID;
	}

	get chainName() {
		if (this.chainId === SEPOLIA_CHAIN_ID) return 'Sepolia';
		if (this.chainId !== null) return `Chain ${this.chainId}`;
		return null;
	}

	/** Connect to an extension and move it to Sepolia. */
	async connect(wallet: InstalledWallet) {
		// Asking twice makes some extensions refuse the second request, and the first still stands.
		if (this.pending?.id === wallet.id) return;
		const attempt = ++this.#attempt;
		/** Checked after every answer, so a wallet the visitor left is asked nothing more. */
		const current = () => attempt === this.#attempt;
		const { provider } = wallet;
		this.error = null;
		this.pending = wallet;

		try {
			let [account] = await provider.request({ method: 'eth_requestAccounts' });
			if (!current()) return;
			let ready = Boolean(account) && (await onSepolia(provider));
			if (!current()) return;
			if (account && !ready) {
				await switchToSepolia(provider, current);
				if (!current()) return;
				ready = await onSepolia(provider);
				if (!current()) return;
				// The visitor may have changed account while the network prompt was open.
				[account] = await provider.request({ method: 'eth_accounts' });
				if (!current()) return;
			}
			if (!account) {
				this.disconnect();
				this.error = 'No account selected.';
				return;
			}
			if (!ready) {
				this.error = WRONG_NETWORK;
				return;
			}

			this.unlisten();
			this.selected = wallet;
			this.chainId = SEPOLIA_CHAIN_ID;
			this.use(account);
			this.listen();
		} catch (e) {
			if (!current()) return;
			// Declining to change network is no reason to drop a wallet that is connected.
			if (!this.connected) this.disconnect();
			this.error = messageOf(e, 'Failed to connect wallet');
		} finally {
			if (current()) this.pending = null;
		}
	}

	/**
	 * Open the extension's own account list. Without this, an extension that has approved
	 * the site before keeps returning the same account.
	 */
	async changeAccount() {
		const wallet = this.selected;
		if (!wallet || this.pending) return;
		const attempt = ++this.#attempt;
		this.error = null;
		this.pending = wallet;

		try {
			await wallet.provider.request({
				method: 'wallet_requestPermissions',
				params: [{ eth_accounts: {} }]
			});
			const events = this.#accountEvents;
			const [account] = await wallet.provider.request({ method: 'eth_accounts' });
			if (attempt !== this.#attempt || events !== this.#accountEvents) return;
			if (account) this.use(account);
		} catch (e) {
			if (attempt !== this.#attempt || codeOf(e) === REJECTED) return;
			this.error = `${wallet.name} can’t change the account from here. Change it in the extension.`;
		} finally {
			if (attempt === this.#attempt) this.pending = null;
		}
	}

	disconnect() {
		++this.#attempt;
		this.unlisten();
		this.address = null;
		this.chainId = null;
		this.client = null;
		this.error = null;
		this.selected = null;
		this.pending = null;
	}

	private use(account: `0x${string}`) {
		if (!this.selected) return;
		this.address = account;
		this.client = createWalletClient({
			account,
			chain: sepolia,
			transport: custom(this.selected.provider)
		});
	}

	private onAccountsChanged = (accounts: `0x${string}`[]) => {
		this.#accountEvents += 1;
		if (accounts.length === 0) this.disconnect();
		else this.use(accounts[0]);
	};

	private onChainChanged = async (chainIdHex: string) => {
		const provider = this.selected?.provider;
		this.chainId = Number(chainIdHex);
		if (!provider || this.chainId === SEPOLIA_CHAIN_ID) {
			this.error = null;
			return;
		}
		let switched = false;
		try {
			await switchToSepolia(provider, () => this.selected?.provider === provider);
			switched = await onSepolia(provider);
		} catch {
			// Declined, or the wallet cannot switch. Either way it is still on another network.
		}
		if (this.selected?.provider !== provider) return;
		if (switched) this.chainId = SEPOLIA_CHAIN_ID;
		// The visitor may have gone back by hand and dismissed the prompt.
		this.error = this.correctChain ? null : WRONG_NETWORK;
	};

	private listen() {
		this.selected?.provider.on('accountsChanged', this.onAccountsChanged);
		this.selected?.provider.on('chainChanged', this.onChainChanged);
	}

	private unlisten() {
		this.selected?.provider.removeListener('accountsChanged', this.onAccountsChanged);
		this.selected?.provider.removeListener('chainChanged', this.onChainChanged);
	}
}

async function onSepolia(provider: EIP1193Provider): Promise<boolean> {
	return Number(await provider.request({ method: 'eth_chainId' })) === SEPOLIA_CHAIN_ID;
}

async function switchToSepolia(provider: EIP1193Provider, wanted: () => boolean): Promise<void> {
	const chainId = numberToHex(SEPOLIA_CHAIN_ID);
	try {
		await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
	} catch (e) {
		if (codeOf(e) !== CHAIN_NOT_ADDED) throw e;
		if (!wanted()) return;
		await provider.request({
			method: 'wallet_addEthereumChain',
			params: [
				{
					chainId,
					chainName: sepolia.name,
					nativeCurrency: sepolia.nativeCurrency,
					rpcUrls: [sepolia.rpcUrls.default.http[0]],
					blockExplorerUrls: [sepolia.blockExplorers.default.url]
				}
			]
		});
	}
}

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** Extensions often reject with a plain object rather than an Error. */
function messageOf(error: unknown, fallback: string): string {
	const message = (error as { message?: unknown } | null)?.message;
	return typeof message === 'string' && message ? message : fallback;
}

export const wallet = new WalletState();
