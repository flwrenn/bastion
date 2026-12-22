import { describe, expect, it } from 'vitest';
import { advance, record, type History } from './reorg';

/** The states a visitor clicks through, starting from an operation in `block`. */
function walk(block: number, clicks: number): History[] {
	const states = [record(block)];
	for (let i = 0; i < clicks; i++) states.push(advance(states[i]));
	return states;
}

describe('the history of an operation whose block is replaced', () => {
	const [recorded, replaced, withdrawn, restored] = walk(7, 3);

	it('holds one row once three blocks lie on top', () => {
		expect(recorded).toMatchObject({ phase: 'recorded', row: 7, chain: { tip: 10 } });
	});

	it('still names the lost block until the indexer looks again', () => {
		expect(replaced).toMatchObject({
			phase: 'replaced',
			row: 7,
			chain: { tip: 11, operation: 9, replaced: { from: 7, to: 10 } }
		});
	});

	it('withdraws the row while the new block is too new to read', () => {
		expect(withdrawn).toMatchObject({ phase: 'withdrawn', row: null, scan: { from: 4, to: 8 } });
	});

	it('restores the row at the new block, one block later', () => {
		expect(restored).toMatchObject({
			phase: 'recorded',
			row: 9,
			chain: { tip: 12, operation: 9 },
			scan: { from: 5, to: 9 }
		});
	});

	it('can happen again to the restored row', () => {
		const [again, , back] = walk(7, 6).slice(4);
		expect(again).toMatchObject({ phase: 'replaced', row: 9, chain: { operation: 11 } });
		expect(back).toMatchObject({ phase: 'recorded', row: 11 });
	});
});

it.each([1, 3, 250])('from block %i, no pass leaves a row that the chain contradicts', (block) => {
	const states = walk(block, 9);
	for (const { phase, row, chain, scan } of states) {
		expect(scan.from).toBeGreaterThanOrEqual(0);
		if (phase === 'replaced') continue;
		expect(scan.to).toBe(chain.tip - 3);
		expect(row).toBe(chain.operation <= scan.to ? chain.operation : null);
	}
	expect(states.at(-1)).toMatchObject({ phase: 'recorded', row: block + 6 });
});
