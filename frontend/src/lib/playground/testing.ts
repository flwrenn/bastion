/** Shared by the tests that send messages of their own. */

import { erc20Abi, type Hex } from 'viem';
import { ACCOMPLICE } from '$lib/chain/attacks';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import type { World } from './world';

export const own = (world: World, callData: Hex) => world.attempt({ attempt: 'custom', callData });

/** Take these checks out of the contract and put all others back. */
export const without = (world: World, ...checks: number[]) =>
	world.chain.removeChecks(checks.map((index) => world.chain.checks[index]));

/** What the owner would lose if an attack were not undone, read from the contracts. */
export async function belongings({ chain, account, appKey }: World) {
	const ofAccount = { address: account, abi: SmartAccountAbi } as const;
	const tokens = { address: chain.contracts.faucetToken, abi: erc20Abi } as const;
	return {
		owner: await chain.read({ ...ofAccount, functionName: 'owner' }),
		appKey: await chain.read({ ...ofAccount, functionName: 'sessionKeys', args: [appKey] }),
		secondKey: await chain.read({ ...ofAccount, functionName: 'sessionKeys', args: [ACCOMPLICE] }),
		ether: await chain.balanceOf(account),
		tokens: await chain.read({ ...tokens, functionName: 'balanceOf', args: [account] }),
		allowance: await chain.read({
			...tokens,
			functionName: 'allowance',
			args: [account, ACCOMPLICE]
		})
	};
}
