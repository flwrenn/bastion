import { World, validationSource } from '$lib/playground/world';
import type { FirstRun } from '$lib/playground/playground.svelte';

/** Runs the contracts once while the site is built, so the page opens on a real result. */
export async function load(): Promise<{ first: FirstRun }> {
	const world = await World.create();
	const { counter, faucetToken } = world.chain.contracts;
	return {
		first: {
			run: await world.attempt('addOne'),
			allowedCall: world.allowedCall,
			contracts: { counter, faucetToken },
			checks: world.chain.checks,
			source: validationSource()
		}
	};
}
