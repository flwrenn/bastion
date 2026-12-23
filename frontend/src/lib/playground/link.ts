/**
 * An attack as the end of an address: the whole message, and the checks that were out of
 * the contract. It carries what was sent and never what came of it, so whoever opens it
 * sees their own copy of the contracts decide.
 */

import { bytesToHex, hexToBytes, type Hex } from 'viem';
import { CHECKS, type CheckIndex } from './checks';
import { MAX_BYTES } from './draft';
import { MIN_BYTES } from './message';

export type Shared = { callData: Hex; removed: CheckIndex[] };

const PREFIX = '#try=';

export const isLink = (hash: string) => hash.startsWith(PREFIX);

export function toLink({ callData, removed }: { callData: Hex; removed: number[] }): string {
	const packed = btoa(String.fromCharCode(...hexToBytes(callData)))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replace(/=+$/, '');
	return PREFIX + packed + (removed.length ? `&without=${removed.join('')}` : '');
}

/** Anyone can write a link, so one that does not hold a whole message gives null. */
export function readLink(hash: string): Shared | null {
	const [, packed, without = ''] = /^#try=([\w-]+)(?:&without=(\d+))?$/.exec(hash) ?? [];
	if (!packed) return null;
	const removed = [...without].map(Number);
	if (new Set(removed).size < removed.length || removed.some((index) => index >= CHECKS.length)) {
		return null;
	}
	try {
		const text = atob(packed.replaceAll('-', '+').replaceAll('_', '/'));
		if (text.length < MIN_BYTES || text.length > MAX_BYTES) return null;
		const callData = bytesToHex(Uint8Array.from(text, (character) => character.charCodeAt(0)));
		return { callData, removed: removed as CheckIndex[] };
	} catch {
		// `atob` throws on a length no encoder produces.
		return null;
	}
}
