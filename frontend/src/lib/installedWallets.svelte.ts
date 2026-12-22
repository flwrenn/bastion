import type { EIP1193Provider } from 'viem';

export type InstalledWallet = {
	id: string;
	name: string;
	/** A `data:` image, or null when the wallet did not send a usable one. */
	icon: string | null;
	provider: EIP1193Provider;
};

/**
 * The wallet extensions in this browser, found with EIP-6963: the page asks, and each
 * extension answers with its name, icon and own provider. `window.ethereum` holds only one
 * of them, whichever claimed it last, so it is the fallback for a wallet that never answers.
 */
export class InstalledWallets {
	#announced = $state.raw<InstalledWallet[]>([]);
	#injected = $state.raw<EIP1193Provider | null>(null);

	get list(): InstalledWallet[] {
		if (this.#announced.length || !this.#injected) return this.#announced;
		return [{ id: 'injected', name: 'Browser wallet', icon: null, provider: this.#injected }];
	}

	/** Start listening, and return a function that stops. */
	watch(page: EventTarget & { ethereum?: EIP1193Provider } = window): () => void {
		const announce = (event: Event) => {
			const wallet = readAnnouncement((event as CustomEvent<unknown>).detail);
			if (!wallet) return;
			// An extension answers every request, so the same one can arrive more than once.
			const others = this.#announced.filter(({ id }) => id !== wallet.id);
			this.#announced = [...others, wallet].sort((a, b) => a.name.localeCompare(b.name));
		};
		const ask = () => {
			this.#injected = isProvider(page.ethereum) ? page.ethereum : null;
			page.dispatchEvent(new Event('eip6963:requestProvider'));
		};

		page.addEventListener('eip6963:announceProvider', announce);
		// Older wallets inject late, and a visitor may install one and come back to the tab.
		page.addEventListener('ethereum#initialized', ask);
		page.addEventListener('focus', ask);
		ask();
		return () => {
			page.removeEventListener('eip6963:announceProvider', announce);
			page.removeEventListener('ethereum#initialized', ask);
			page.removeEventListener('focus', ask);
		};
	}
}

/** Any script on the page can send an announcement, so nothing in it is taken on trust. */
function readAnnouncement(detail: unknown): InstalledWallet | null {
	const { info, provider } = (detail ?? {}) as {
		info?: Record<string, unknown>;
		provider?: Partial<EIP1193Provider>;
	};
	if (typeof info?.uuid !== 'string' || typeof info.name !== 'string' || !info.name) return null;
	if (!isProvider(provider)) return null;
	const { uuid, name, icon } = info;
	return {
		id: uuid,
		name,
		// A remote address would tell its server who is visiting.
		icon: typeof icon === 'string' && icon.startsWith('data:image/') ? icon : null,
		provider
	};
}

/** A connection listens to the wallet and stops again, so it needs all three methods. */
function isProvider(wallet: Partial<EIP1193Provider> | undefined): wallet is EIP1193Provider {
	return [wallet?.request, wallet?.on, wallet?.removeListener].every(
		(method) => typeof method === 'function'
	);
}

export const installedWallets = new InstalledWallets();
