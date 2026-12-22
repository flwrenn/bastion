import { EventEmitter } from 'node:events';
import type { EIP1193Provider } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InstalledWallets, type InstalledWallet } from './installedWallets.svelte';
import { WalletState } from './wallet.svelte';

const SEPOLIA = '0xaa36a7';
const ALICE = '0x00000000000000000000000000000000000A11cE';
const BOB = '0x0000000000000000000000000000000000000B0b';
const ICON = 'data:image/svg+xml,<svg/>';

type Answers = Record<string, (params?: unknown) => unknown>;

/** An extension that records what it is asked. */
function extension(name: string, account: string, answers: Answers = {}) {
	const events = new EventEmitter();
	const calls: string[] = [];
	const state = { account, chain: SEPOLIA };
	const defaults: Answers = {
		eth_requestAccounts: () => (state.account ? [state.account] : []),
		eth_accounts: () => (state.account ? [state.account] : []),
		eth_chainId: () => state.chain,
		wallet_switchEthereumChain: () => ((state.chain = SEPOLIA), null),
		wallet_requestPermissions: () => [],
		personal_sign: () => `0x${name}`
	};
	const provider = {
		on: events.on.bind(events),
		removeListener: events.removeListener.bind(events),
		async request({ method, params }: { method: string; params?: unknown }) {
			const held = calls.push(method) === pause.at;
			const answer = answers[method] ?? defaults[method];
			try {
				if (!answer) throw Object.assign(new Error(`${method} is not supported`), { code: 4200 });
				return await answer(params);
			} finally {
				// The answer is settled by now, and goes stale while it waits here.
				if (held) await new Promise<void>((resolve) => (pause.release = resolve));
			}
		}
	} as unknown as EIP1193Provider;
	/** Makes the extension sit on its answer to one request, counted from 1. */
	const pause = { at: 0, release: () => {} };
	const wallet: InstalledWallet = { id: name, name, icon: null, provider };
	return { wallet, provider, calls, state, events, pause };
}

const rejects = (code: number, message: string) => () => {
	// Extensions reject with plain objects, not Errors.
	throw { code, message };
};

describe('finding installed wallets', () => {
	const announce = (page: EventTarget, info: object, provider: unknown) =>
		page.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info, provider } }));

	/** A page where each given extension answers the request, as EIP-6963 asks of them. */
	function pageWith(names: string[], ethereum?: EIP1193Provider) {
		const page = Object.assign(new EventTarget(), { ethereum });
		page.addEventListener('eip6963:requestProvider', () => {
			for (const name of names) {
				const info = { uuid: name, name, icon: ICON, rdns: `test.${name}` };
				announce(page, info, extension(name, ALICE).provider);
			}
		});
		return page;
	}

	it('lists every extension once, however often it answers', () => {
		const wallets = new InstalledWallets();
		const page = pageWith(['Rabby', 'MetaMask'], extension('decoy', ALICE).provider);
		wallets.watch(page);
		page.dispatchEvent(new Event('focus'));
		expect(wallets.list.map(({ name }) => name)).toEqual(['MetaMask', 'Rabby']);
	});

	it('adds an extension that announces itself late', () => {
		const wallets = new InstalledWallets();
		const page = pageWith(['Rabby']);
		wallets.watch(page);
		announce(page, { uuid: 'x', name: 'Frame', icon: ICON }, extension('Frame', BOB).provider);
		expect(wallets.list.map(({ name }) => name)).toEqual(['Frame', 'Rabby']);
	});

	it('falls back to window.ethereum only when nothing answers', () => {
		const { provider } = extension('old', ALICE);
		const wallets = new InstalledWallets();
		wallets.watch(pageWith([], provider));
		expect(wallets.list).toEqual([
			{ id: 'injected', name: 'Browser wallet', icon: null, provider }
		]);

		const none = new InstalledWallets();
		none.watch(pageWith([]));
		expect(none.list).toEqual([]);
	});

	it('ignores malformed announcements and drops icons that would load from the network', () => {
		const page = pageWith([]);
		const wallets = new InstalledWallets();
		wallets.watch(page);
		const { provider } = extension('ok', ALICE);
		announce(page, { uuid: '1', name: 'No provider' }, undefined);
		announce(page, { uuid: '2' }, provider);
		announce(page, { uuid: '4', name: 'No on' }, { ...provider, on: undefined });
		announce(page, { uuid: '5', name: 'No off' }, { ...provider, removeListener: undefined });
		announce(page, { name: 'No id' }, provider);
		page.dispatchEvent(new CustomEvent('eip6963:announceProvider'));
		announce(page, { uuid: '3', name: 'Tracker', icon: 'https://example.com/x.png' }, provider);
		expect(wallets.list).toMatchObject([{ id: '3', name: 'Tracker', icon: null }]);
	});

	it('stops listening when told to', () => {
		const page = pageWith([]);
		const wallets = new InstalledWallets();
		wallets.watch(page)();
		announce(page, { uuid: '1', name: 'Late', icon: ICON }, extension('Late', ALICE).provider);
		expect(wallets.list).toEqual([]);
	});
});

describe('using the picked wallet', () => {
	let wallet: WalletState;
	const decoy = extension('decoy', ALICE);
	beforeEach(() => {
		wallet = new WalletState();
		vi.stubGlobal('window', { ethereum: decoy.provider });
		return () => {
			vi.unstubAllGlobals();
			expect(decoy.calls).toEqual([]);
		};
	});

	it('connects, signs and switches network through that extension alone', async () => {
		const rabby = extension('Rabby', BOB);
		rabby.state.chain = '0x1';
		await wallet.connect(rabby.wallet);
		expect(wallet).toMatchObject({ address: BOB, correctChain: true, pending: null, error: null });
		expect(rabby.calls).toContain('wallet_switchEthereumChain');

		await wallet.client!.signMessage({ message: 'hello' });
		expect(rabby.calls.at(-1)).toBe('personal_sign');
	});

	/** Everything the page can ask of an extension, from one that lacks Sepolia. */
	const tasks = {
		connect: (metamask: InstalledWallet) => wallet.connect(metamask),
		switchNetwork: () => wallet.switchNetwork(),
		changeAccount: () => wallet.changeAccount()
	};
	async function prepare(task: keyof typeof tasks) {
		const metamask = extension('MetaMask', ALICE, {
			wallet_switchEthereumChain: rejects(4902, 'Unknown chain.'),
			wallet_addEthereumChain: () => ((metamask.state.chain = SEPOLIA), null)
		});
		if (task !== 'connect') await wallet.connect(metamask.wallet);
		if (task !== 'changeAccount') metamask.state.chain = '0x1';
		return { metamask, before: metamask.calls.length };
	}
	const waits: [keyof typeof tasks, number][] = [
		...[1, 2, 3, 4, 5, 6].map((n) => ['connect', n] as [keyof typeof tasks, number]),
		...[1, 2, 3, 4].map((n) => ['switchNetwork', n] as [keyof typeof tasks, number]),
		...[1, 2].map((n) => ['changeAccount', n] as [keyof typeof tasks, number])
	];

	it.each(waits)(
		'asks a wallet nothing more once it is left, in %s at wait %i',
		async (task, at) => {
			const { metamask, before } = await prepare(task);
			metamask.pause.at = before + at;
			const run = tasks[task](metamask.wallet);
			await vi.waitFor(() => expect(metamask.calls).toHaveLength(before + at));

			wallet.disconnect();
			await wallet.connect(extension('Rabby', BOB).wallet);
			metamask.pause.release();
			await run;
			metamask.events.emit('accountsChanged', [ALICE]);
			metamask.events.emit('chainChanged', '0x1');
			expect(metamask.calls).toHaveLength(before + at);
			expect(wallet).toMatchObject({
				address: BOB,
				correctChain: true,
				error: null,
				pending: null
			});
			expect(wallet.selected?.name).toBe('Rabby');
		}
	);

	// The last account each task reads. Earlier ones are read again, so they prove nothing.
	it.each([
		['connect', 6],
		['changeAccount', 2]
	] as const)(
		'believes a reported account over an older answer, in %s at wait %i',
		async (task, at) => {
			const { metamask, before } = await prepare(task);
			metamask.pause.at = before + at;
			const run = tasks[task](metamask.wallet);
			await vi.waitFor(() => expect(metamask.calls).toHaveLength(before + at));

			metamask.state.account = BOB;
			metamask.events.emit('accountsChanged', [BOB]);
			metamask.pause.release();
			await run;
			expect(wallet).toMatchObject({ address: BOB, error: null, pending: null });
			expect(wallet.client?.account.address).toBe(BOB);
		}
	);

	it.each([
		['connect', 5],
		['connect', 6],
		['switchNetwork', 4]
	] as const)('notices that the wallet left Sepolia during %s at wait %i', async (task, at) => {
		const { metamask, before } = await prepare(task);
		metamask.pause.at = before + at;
		const run = tasks[task](metamask.wallet);
		await vi.waitFor(() => expect(metamask.calls).toHaveLength(before + at));

		metamask.state.chain = '0x1';
		metamask.events.emit('chainChanged', '0x1');
		metamask.pause.release();
		await run;
		expect(wallet).toMatchObject({ connected: task !== 'connect', correctChain: false });
		expect(wallet.error).toContain('switch to the Sepolia');
	});

	it.each(['connect', 'changeAccount'] as const)(
		'ends with no wallet when %s finds no account',
		async (task) => {
			const { metamask } = await prepare(task);
			metamask.state.account = '';
			await tasks[task](metamask.wallet);
			expect(wallet).toMatchObject({ connected: false, selected: null, pending: null });
		}
	);

	it.each([
		['connect', 'eth_requestAccounts'],
		['switchNetwork', 'wallet_switchEthereumChain'],
		['changeAccount', 'wallet_requestPermissions']
	] as const)('ignores a late refusal of %s from a wallet already left', async (task, method) => {
		const answers: Answers = {};
		const metamask = extension('MetaMask', ALICE, answers);
		if (task !== 'connect') await wallet.connect(metamask.wallet);
		if (task === 'switchNetwork') metamask.state.chain = '0x1';
		answers[method] = rejects(4200, 'Refused.');
		metamask.pause.at = metamask.calls.length + (task === 'switchNetwork' ? 2 : 1);
		const run = tasks[task](metamask.wallet);
		await vi.waitFor(() => expect(metamask.calls).toHaveLength(metamask.pause.at));

		wallet.disconnect();
		await wallet.connect(extension('Rabby', BOB).wallet);
		metamask.pause.release();
		await run;
		expect(wallet).toMatchObject({ address: BOB, error: null, pending: null });
	});

	it('lets a second click on the same wallet wait for the first', async () => {
		let approve = (_: string[]) => {};
		const metamask = extension('MetaMask', ALICE, {
			eth_requestAccounts: () => new Promise((resolve) => (approve = resolve))
		});
		const first = wallet.connect(metamask.wallet);
		await wallet.connect(metamask.wallet);
		approve([ALICE]);
		await first;
		expect(metamask.calls.filter((call) => call === 'eth_requestAccounts')).toHaveLength(1);
		expect(wallet).toMatchObject({ address: ALICE, error: null, pending: null });
	});

	it('uses the account picked while the network prompt was open', async () => {
		const metamask = extension('MetaMask', ALICE, {
			wallet_switchEthereumChain: () => {
				Object.assign(metamask.state, { account: BOB, chain: SEPOLIA });
				return null;
			}
		});
		metamask.state.chain = '0x1';
		await wallet.connect(metamask.wallet);
		expect(wallet.address).toBe(BOB);
	});

	it('stops listening to a wallet after leaving it', async () => {
		const first = extension('MetaMask', ALICE);
		await wallet.connect(first.wallet);
		expect(first.events.eventNames()).toEqual(['accountsChanged', 'chainChanged']);
		wallet.disconnect();
		expect(first.events.eventNames()).toEqual([]);
	});

	it('shows why a connection failed when the extension rejects with a plain object', async () => {
		const no = extension('No', ALICE, { eth_requestAccounts: rejects(4001, 'User rejected.') });
		await wallet.connect(no.wallet);
		expect(wallet).toMatchObject({ connected: false, error: 'User rejected.', pending: null });
	});

	it('changes to the account picked in the extension', async () => {
		const metamask = extension('MetaMask', ALICE, {
			wallet_requestPermissions: () => ((metamask.state.account = BOB), [])
		});
		await wallet.connect(metamask.wallet);
		await wallet.changeAccount();
		expect(wallet.address).toBe(BOB);
		expect(wallet.client?.account.address).toBe(BOB);
	});

	it('keeps the account when the visitor cancels, and says so when it cannot change', async () => {
		const answers: Answers = { wallet_requestPermissions: rejects(4001, 'User rejected.') };
		const { wallet: picked } = extension('Rabby', ALICE, answers);
		await wallet.connect(picked);
		await wallet.changeAccount();
		expect(wallet).toMatchObject({ address: ALICE, error: null, pending: null });

		answers.wallet_requestPermissions = rejects(4200, 'Unsupported method');
		await wallet.changeAccount();
		expect(wallet.address).toBe(ALICE);
		expect(wallet.error).toContain('Rabby can’t change the account from here');
	});

	it('reports a wallet that is moved off Sepolia and will not come back', async () => {
		const metamask = extension('MetaMask', ALICE, {
			wallet_switchEthereumChain: rejects(4001, 'User rejected.')
		});
		await wallet.connect(metamask.wallet);
		metamask.state.chain = '0x1';
		metamask.events.emit('chainChanged', '0x1');
		await vi.waitFor(() => expect(wallet.error ?? '').toContain('switch to the Sepolia'));
		expect(wallet).toMatchObject({ correctChain: false, chainName: 'Chain 1', address: ALICE });

		// Declining again from the page's own button keeps the wallet connected.
		await wallet.switchNetwork();
		expect(wallet).toMatchObject({ connected: true, correctChain: false });
		expect(wallet.error).toContain('switch to the Sepolia');

		metamask.state.chain = SEPOLIA;
		metamask.events.emit('chainChanged', SEPOLIA);
		expect(wallet).toMatchObject({ correctChain: true, error: null });
	});
});
