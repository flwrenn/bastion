const PUSH1 = 0x60;
const PUSH32 = 0x7f;

export type SourceMapInput = {
	/** Runtime bytecode the map describes. */
	code: Uint8Array;
	/** Solidity's compressed source map: `start:length:file:jump:modifier` per instruction. */
	sourceMap: string;
	/** Index of `source` in the compiler's file list. */
	sourceId: number;
	source: string;
};

/** A span of source text, with its 1-based first line. */
export type SourceSpan = { line: number; text: string };

/**
 * Maps each program counter to the source span that produced the instruction there.
 * Instructions that came from another file or from the compiler are absent.
 */
export function mapSource({
	code,
	sourceMap,
	sourceId,
	source
}: SourceMapInput): Map<number, SourceSpan> {
	// Map offsets count UTF-8 bytes, and SmartAccount.sol's comments are not ASCII.
	const bytes = new TextEncoder().encode(source);
	const decoder = new TextDecoder();
	const lineStarts = [0];
	bytes.forEach((byte, i) => {
		if (byte === 0x0a) lineStarts.push(i + 1);
	});

	const lineAt = (offset: number) => {
		let low = 0;
		let high = lineStarts.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (lineStarts[mid] <= offset) low = mid;
			else high = mid - 1;
		}
		return low + 1;
	};

	const spans = new Map<number, SourceSpan>();
	const entries = sourceMap.split(';');
	// An empty field repeats the previous entry's value.
	let start = 0;
	let length = 0;
	let file = 0;
	let pc = 0;
	for (const entry of entries) {
		if (pc >= code.length) break;
		const [s, l, f] = entry.split(':');
		if (s) start = Number(s);
		if (l) length = Number(l);
		if (f) file = Number(f);
		if (file === sourceId) {
			spans.set(pc, {
				line: lineAt(start),
				text: decoder.decode(bytes.subarray(start, start + length))
			});
		}
		const op = code[pc];
		pc += 1 + (op >= PUSH1 && op <= PUSH32 ? op - PUSH1 + 1 : 0);
	}

	return spans;
}
