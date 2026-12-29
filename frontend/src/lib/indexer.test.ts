import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UserOperation } from './indexer.svelte';

vi.mock('$env/dynamic/public', () => ({ env: { PUBLIC_INDEXER_URL: 'http://indexer.test' } }));

/** The page the feed asks for. A shorter answer means that there is nothing older. */
const PAGE = 50;

class FakeSocket {
	static last: FakeSocket;
	onopen?: () => void;
	onmessage?: (event: { data: string }) => void;
	onclose?: () => void;
	constructor() {
		FakeSocket.last = this;
	}
	close() {
		this.onclose?.();
	}
}

/** What the indexer has stored, newest first. */
let stored: UserOperation[];
/** Holds back the next answers until they are released, to let a message overtake them. */
let held: (() => void)[] | null;
/** Makes the answers from then on fail. */
let broken: boolean;
let feed: typeof import('./indexer.svelte').feed;

const op = (name: string, blockNumber: number, tx = 'a') =>
	({ userOpHash: name, blockNumber, logIndex: 0, txHash: tx }) as UserOperation;
const shown = () => feed.operations.map((o) => `${o.userOpHash}@${o.blockNumber}${o.txHash}`);
const settle = () => vi.advanceTimersByTimeAsync(0);
const receive = (message: object) => FakeSocket.last.onmessage?.({ data: JSON.stringify(message) });

beforeEach(async () => {
	vi.useFakeTimers();
	vi.resetModules();
	vi.stubGlobal('WebSocket', FakeSocket);
	vi.stubGlobal('fetch', async (url: string) => {
		const limit = Number(new URL(url).searchParams.get('limit'));
		const body = { data: stored.slice(0, limit) };
		if (url.includes('operations') && held) await new Promise<void>((done) => held?.push(done));
		return { ok: !broken, json: async () => body };
	});
	held = null;
	broken = false;
	stored = [op('B', 101), op('A', 100)];
	({ feed } = await import('./indexer.svelte'));
	feed.connect();
	FakeSocket.last.onopen?.();
	await settle();
	expect(shown()).toEqual(['B@101a', 'A@100a']);
});

afterEach(() => {
	feed.disconnect();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('follows a reorg that the indexer announces', async () => {
	stored = [op('C', 102), op('A', 101, 'b')];
	receive(op('A', 101, 'b'));
	receive(op('C', 102));
	receive({ type: 'resync' });
	await settle();
	expect(shown()).toEqual(['C@102a', 'A@101b']);
});

it('follows a reorg while it polls, with no message to announce it', async () => {
	FakeSocket.last.close();
	await settle();
	stored = [op('A', 101, 'b')];
	await vi.advanceTimersByTimeAsync(5_000);
	expect(shown()).toEqual(['A@101b']);

	stored = [];
	await vi.advanceTimersByTimeAsync(5_000);
	expect(shown()).toEqual([]);
});

it('keeps the rows that are older than a full page', async () => {
	const newer = Array.from({ length: PAGE }, (_, i) => op(`N${i}`, 300 - i));
	stored = [...newer, ...stored];
	FakeSocket.last.onopen?.();
	await settle();
	expect(shown()).toHaveLength(PAGE + 2);
	expect(shown().slice(-2)).toEqual(['B@101a', 'A@100a']);
});

it('keeps an operation that arrives while a page is on its way', async () => {
	held = [];
	FakeSocket.last.onopen?.();
	receive(op('C', 102));
	held.forEach((release) => release());
	await settle();
	expect(shown()).toEqual(['C@102a', 'B@101a', 'A@100a']);
});

it('keeps the new place of an operation that moves while a page is on its way', async () => {
	held = [];
	receive({ type: 'resync' });
	receive(op('A', 102, 'b'));
	held.forEach((release) => release());
	await settle();
	expect(shown()).toEqual(['A@102b', 'B@101a']);
});

it('trusts a full page over a live row that is too old to be on it', async () => {
	const newer = Array.from({ length: PAGE - 1 }, (_, i) => op(`N${i}`, 300 - i));
	stored = [...newer, op('A', 101, 'b')];
	held = [];
	FakeSocket.last.onopen?.();
	receive(op('A', 100));
	held.forEach((release) => release());
	await settle();
	expect(shown().filter((row) => row.startsWith('A'))).toEqual(['A@101b']);
});

it('moves an operation that a full page shows higher up', async () => {
	const newer = Array.from({ length: PAGE - 1 }, (_, i) => op(`N${i}`, 300 - i));
	stored = [op('A', 301, 'b'), ...newer, op('B', 101)];
	FakeSocket.last.onopen?.();
	await settle();
	expect(shown().filter((row) => row.startsWith('A'))).toEqual(['A@301b']);
});

it.each([
	['first', [0, 1]],
	['last', [1, 0]]
])('shows the later of two pages when the earlier one is answered %s', async (_, order) => {
	feed.disconnect();
	stored = [op('C', 102)];
	held = [];
	feed.connect();
	stored = [op('A', 101, 'b')];
	FakeSocket.last.onopen?.();
	for (const i of order) {
		held[i]();
		await settle();
	}
	expect(shown()).toEqual(['A@101b']);
});

it('stays connected when polls from before the socket opened fail late', async () => {
	FakeSocket.last.close();
	await settle();
	held = [];
	await vi.advanceTimersByTimeAsync(15_000);
	const late = held;
	held = null;
	FakeSocket.last.onopen?.();
	await settle();
	expect(late.length).toBeGreaterThanOrEqual(3);
	broken = true;
	late.forEach((release) => release());
	await settle();
	expect(feed.status).toBe('connected');
});

it('keeps polling when polls from an earlier outage fail late', async () => {
	FakeSocket.last.close();
	await settle();
	held = [];
	await vi.advanceTimersByTimeAsync(15_000);
	const late = [...held];
	// The socket is back only for a moment, so no page has arrived since.
	FakeSocket.last.onopen?.();
	FakeSocket.last.close();
	broken = true;
	late.forEach((release) => release());
	await settle();
	expect(feed.status).toBe('polling');
});

it('keeps polling when a later poll of the same outage has been answered', async () => {
	FakeSocket.last.close();
	await settle();
	held = [];
	await vi.advanceTimersByTimeAsync(15_000);
	const late = held;
	held = null;
	await vi.advanceTimersByTimeAsync(5_000);
	broken = true;
	late.forEach((release) => release());
	await settle();
	expect(feed.status).toBe('polling');
});
