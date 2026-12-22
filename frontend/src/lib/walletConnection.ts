import { numberToHex, type EIP1193Provider } from 'viem';
import { sepolia } from 'viem/chains';
import type { InstalledWallet } from './installedWallets.svelte';

const CHAIN_NOT_ADDED = 4902;

/** Thrown at whoever still waits on an extension after the visitor has left it. */
export class LeftWallet extends Error {}

/**
 * One extension the visitor picked, from the click until they leave it. Every request to
 * the extension goes through here, which keeps two promises for all of them:
 *
 * - After `close`, nothing more is asked, and an answer still on its way is dropped.
 * - What the extension reports outranks the answer to a question asked before the report.
 */
export class Connection {
	readonly wallet: InstalledWallet;
	/** The account in use, or null when the extension shares none. */
	readonly account = new Known<`0x${string}` | null>(null);
	readonly chainId = new Known<number | null>(null);
	#changed: () => void;
	#open = true;

	constructor(wallet: InstalledWallet, changed: () => void) {
		this.wallet = wallet;
		this.#changed = changed;
		wallet.provider.on('accountsChanged', this.#onAccounts);
		wallet.provider.on('chainChanged', this.#onChain);
	}

	close(): void {
		this.#open = false;
		this.wallet.provider.removeListener('accountsChanged', this.#onAccounts);
		this.wallet.provider.removeListener('chainChanged', this.#onChain);
	}

	async ask<T>(request: (provider: EIP1193Provider) => Promise<T>): Promise<T> {
		if (!this.#open) throw new LeftWallet();
		try {
			const answer = await request(this.wallet.provider);
			if (this.#open) return answer;
		} catch (error) {
			if (this.#open) throw error;
		}
		throw new LeftWallet();
	}

	/** Ask to share an account. The extension prompts only if it has not agreed before. */
	requestAccount() {
		return this.account.learn(() =>
			this.ask(async (p) => first(await p.request({ method: 'eth_requestAccounts' })))
		);
	}

	readAccount() {
		return this.account.learn(() =>
			this.ask(async (p) => first(await p.request({ method: 'eth_accounts' })))
		);
	}

	/** Prompt for a move to Sepolia if needed, and tell whether the extension is there. */
	async moveToSepolia(): Promise<boolean> {
		if ((await this.#readChain()) === sepolia.id) return true;
		const chainId = numberToHex(sepolia.id);
		try {
			await this.ask((p) =>
				p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] })
			);
		} catch (error) {
			if (codeOf(error) !== CHAIN_NOT_ADDED) throw error;
			await this.ask((p) =>
				p.request({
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
				})
			);
		}
		return (await this.#readChain()) === sepolia.id;
	}

	#readChain() {
		return this.chainId.learn(() =>
			this.ask(async (p) => Number(await p.request({ method: 'eth_chainId' })))
		);
	}

	#onAccounts = (accounts: `0x${string}`[]) => {
		this.account.report(first(accounts));
		this.#changed();
	};

	#onChain = (chainId: string) => {
		this.chainId.report(Number(chainId));
		this.#changed();
	};
}

/** A value the page can ask for and the extension can also report by itself. */
class Known<T> {
	value: T;
	#reports = 0;

	constructor(value: T) {
		this.value = value;
	}

	report(value: T): void {
		this.value = value;
		this.#reports += 1;
	}

	async learn(ask: () => Promise<T>): Promise<T> {
		const reports = this.#reports;
		const answer = await ask();
		if (reports === this.#reports) this.value = answer;
		return this.value;
	}
}

const first = (accounts: readonly `0x${string}`[]) => accounts[0] ?? null;

export const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;
