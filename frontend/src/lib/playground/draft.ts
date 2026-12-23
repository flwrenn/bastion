/** A message the visitor is writing. Bytes are two hex characters each, as in `Message`. */

import type { Hex } from 'viem';

/** More than any call here needs, and little enough to fit in a link. */
export const MAX_BYTES = 512;
const WORD = 32;

/** Overwrite bytes from a position on. What would run past the end is dropped. */
export function overwrite(bytes: readonly string[], at: number, hex: Hex): string[] {
	const written = [...bytes];
	const values = hex.slice(2).toLowerCase().match(/../g) ?? [];
	for (const [i, value] of values.entries()) {
		if (at + i < written.length) written[at + i] = value;
	}
	return written;
}

export const canGrow = (bytes: readonly string[]) => bytes.length + WORD <= MAX_BYTES;

/** Add an empty word at the end, where a call's arguments go. */
export const grow = (bytes: readonly string[]): string[] =>
	canGrow(bytes) ? [...bytes, ...Array<string>(WORD).fill('00')] : [...bytes];
