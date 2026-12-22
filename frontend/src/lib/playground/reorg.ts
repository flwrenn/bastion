/**
 * What Bastion's Go indexer does with one operation when the chain replaces its latest
 * blocks. Each pass follows `planScanRange` and `ReplaceEventsFromBlock`, with the
 * indexer's default settings. The reorg itself is staged.
 */

/** Blocks the indexer stays behind the newest one (`INDEXER_CONFIRMATIONS`). */
export const CONFIRMATIONS = 3;
/** Blocks each pass reads again before the new ones (`INDEXER_REORG_WINDOW`). */
export const REORG_WINDOW = 3;

/** Block numbers, both ends included. */
export type Range = { from: number; to: number };

export type Chain = {
	/** The newest block. */
	tip: number;
	/** The block that holds the operation. */
	operation: number;
	/** The blocks the last reorg threw away. */
	replaced: Range | null;
};

export type History = { chain: Chain; /** What the last pass read. */ scan: Range } & (
	| { phase: 'recorded'; row: number }
	/** The chain has changed and the indexer has not looked: the row names a lost block. */
	| { phase: 'replaced'; row: number }
	| { phase: 'withdrawn'; row: null }
);

/** The history once the operation's block is deep enough to be read. */
export function record(block: number): History {
	const chain = { tip: block + CONFIRMATIONS, operation: block, replaced: null };
	return pass(chain, block - 1);
}

/** The one thing that can happen next in each phase. */
export function advance(history: History): History {
	const { chain, scan } = history;
	switch (history.phase) {
		case 'recorded':
			return { phase: 'replaced', chain: replaceBlocks(chain), scan, row: history.row };
		case 'replaced':
			return pass(chain, scan.to);
		case 'withdrawn':
			return pass({ ...chain, tip: chain.tip + 1 }, scan.to);
	}
}

/**
 * Drop every block from the operation's own up, and grow one block further. The operation
 * lands two blocks later, which is still too new for the next pass to read.
 */
function replaceBlocks({ tip, operation }: Chain): Chain {
	return {
		tip: tip + 1,
		operation: operation + 2,
		replaced: { from: operation, to: tip }
	};
}

/** Read again from below the cursor, and replace every row from there up. */
function pass(chain: Chain, cursor: number): History {
	const scan = {
		from: Math.max(0, cursor - REORG_WINDOW),
		to: chain.tip - CONFIRMATIONS
	};
	const found = chain.operation >= scan.from && chain.operation <= scan.to;
	return found
		? { phase: 'recorded', chain, scan, row: chain.operation }
		: { phase: 'withdrawn', chain, scan, row: null };
}
