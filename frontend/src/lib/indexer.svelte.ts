import { untrack } from 'svelte';
import { env } from '$env/dynamic/public';
export {
	etherscanTx,
	etherscanBlock,
	etherscanAddress,
	formatGasCost,
	formatRevertReason,
	truncateHex
} from '$lib/explorer';

/** Resolve the indexer base URL lazily so $env/dynamic/public is read at call time. */
function indexerUrl(): string {
	return (env.PUBLIC_INDEXER_URL ?? 'http://localhost:3001').replace(/\/+$/, '');
}

const POLL_INTERVAL = 5_000;
const RECONNECT_DELAY = 3_000;
const MAX_RECONNECT_DELAY = 30_000;
const MAX_OPERATIONS = 200;
/** Operations asked for at once. A shorter answer means the indexer has nothing older. */
const PAGE_SIZE = 50;
const MAX_POLL_FAILURES = 3;
const STATS_REFRESH_INTERVAL = 30_000;

/** Shape returned by the indexer REST API and WebSocket feed. */
export interface UserOperation {
	userOpHash: string;
	sender: string;
	paymaster: string;
	target?: string;
	calldata?: string;
	nonce: string;
	success: boolean;
	actualGasCost: string;
	actualGasUsed: string;
	txHash: string;
	blockNumber: number;
	blockTimestamp: number;
	logIndex: number;
	accountDeployed?: boolean;
	revertReason?: `0x${string}`;
}

export type FeedStatus = 'disconnected' | 'connecting' | 'connected' | 'polling';

/** Aggregate statistics returned by GET /api/stats. */
export interface IndexerStats {
	totalOps: number;
	successCount: number;
	successRate: number;
	sponsoredCount: number;
	sponsoredRate: number;
	uniqueSenders: number;
	accountsDeployedCount: number;
}

/**
 * Reactive indexer feed that connects to the WebSocket live feed and falls
 * back to REST API polling when the WebSocket is unavailable.
 *
 * Usage (in a Svelte component):
 *   const feed = new IndexerFeed();
 *   $effect(() => { feed.connect(); return () => feed.disconnect(); });
 */
class IndexerFeed {
	/** Newest first. Replaced as a whole, never changed in place. */
	operations = $state.raw<UserOperation[]>([]);
	stats = $state<IndexerStats | null>(null);
	status = $state<FeedStatus>('disconnected');
	/** Counts the pages of operations received, so a view can tell a recovery from a retry. */
	pages = $state(0);

	private ws: WebSocket | null = null;
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private statsTimer: ReturnType<typeof setInterval> | null = null;
	private abort: AbortController | null = null;
	private pollFailures = 0;
	/** Number of the latest time that polling took over from the WebSocket. */
	private outage = 0;
	private statsFailures = 0;
	private reconnectDelay = RECONNECT_DELAY;
	/**
	 * The server said the rows shown may be wrong. A hole may sit after any of
	 * them, so the next fresh REST page replaces them all.
	 */
	private resyncing = false;
	/** Number of the latest REST page request. */
	private pageSeq = 0;
	/** For a row that came over the WebSocket, `pageSeq` at the time. */
	private arrivedAt = new WeakMap<UserOperation, number>();
	/**
	 * Pages from requests numbered below this are dropped: they began before a
	 * disconnect, the latest resync, or the latest page shown.
	 */
	private pageFloor = 0;

	/**
	 * Open the WebSocket connection and load initial data from REST. A page calls
	 * this in an effect, which must not run again when what it reads here changes.
	 */
	connect() {
		untrack(() => {
			this.disconnect(); // Idempotent — tear down any previous session first.
			this.abort = new AbortController();
			this.reconnectDelay = RECONNECT_DELAY;
			this.status = 'connecting';
			this.refresh();
			this.openWS();
			this.startStatsRefresh();
		});
	}

	/** Tear down all connections and timers. */
	disconnect() {
		this.stopReconnect();
		this.stopPolling();
		this.stopStatsRefresh();
		this.pageFloor = this.pageSeq + 1;
		this.abort?.abort();
		this.abort = null;
		if (this.ws) {
			this.ws.onclose = null; // Prevent reconnect on intentional close.
			this.ws.close();
			this.ws = null;
		}
		this.pollFailures = 0;
		this.status = 'disconnected';
	}

	// --- WebSocket ---

	private openWS() {
		try {
			const wsUrl = indexerUrl().replace(/^http/, 'ws') + '/ws';
			const ws = new WebSocket(wsUrl);

			ws.onopen = () => {
				this.status = 'connected';
				this.stopPolling();
				this.startStatsRefresh(); // Restart stats if stopped during outage.
				// A pending resync keeps the backoff until a fresh page lands, so a
				// REST outage does not turn into a reconnect loop.
				if (!this.resyncing) this.reconnectDelay = RECONNECT_DELAY;
				this.refresh(); // Catch up on operations sent before this socket was registered.
			};

			ws.onmessage = (e: MessageEvent) => {
				let parsed: unknown;
				try {
					parsed = JSON.parse(e.data as string);
				} catch {
					return; // Ignore malformed messages.
				}
				if (typeof parsed !== 'object' || parsed === null) return;
				const msg = parsed as Partial<UserOperation> & { type?: string };
				if (msg.type === 'resync') {
					// The server could not deliver in time, or a reorg dropped or moved rows.
					this.resyncing = true;
					this.pageFloor = this.pageSeq + 1;
					this.refresh();
				} else if (typeof msg.userOpHash === 'string') {
					const op = msg as UserOperation;
					this.arrivedAt.set(op, this.pageSeq);
					this.addOperation(op);
				}
			};

			ws.onclose = () => {
				this.ws = null;
				this.startPolling();
				this.scheduleReconnect();
			};

			ws.onerror = () => {
				// onerror is always followed by onclose; just let onclose handle it.
			};

			this.ws = ws;
		} catch {
			// WebSocket constructor can throw if the URL is invalid.
			this.startPolling();
			this.scheduleReconnect();
		}
	}

	private scheduleReconnect() {
		this.stopReconnect();
		const delay = this.reconnectDelay;
		this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY);
		this.reconnectTimer = setTimeout(() => {
			this.openWS();
		}, delay);
	}

	private stopReconnect() {
		if (this.reconnectTimer !== null) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
	}

	// --- REST polling fallback ---

	private startPolling() {
		if (this.pollTimer !== null) return;
		this.pollFailures = 0;
		this.outage++;
		this.status = 'polling';
		this.poll();
		this.pollTimer = setInterval(() => this.poll(), POLL_INTERVAL);
	}

	private stopPolling() {
		if (this.pollTimer !== null) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
	}

	private async poll() {
		const signal = this.abort?.signal;
		const outage = this.outage;
		const seq = ++this.pageSeq;
		try {
			const res = await fetch(`${indexerUrl()}/api/operations?limit=${PAGE_SIZE}`, { signal });
			if (!res.ok) {
				this.trackPollFailure(seq, outage);
				return;
			}
			this.pollFailures = 0;
			this.startStatsRefresh(); // REST is alive — restart stats if stopped.
			const body: { data: UserOperation[] } = await res.json();
			if (seq >= this.pageFloor) this.applyLatest(body.data, seq);
		} catch {
			// Ignore AbortError from disconnect(); track real failures.
			// Check the captured signal, not this.abort, to avoid races with
			// rapid disconnect/connect replacing the controller.
			if (!signal?.aborted) {
				this.trackPollFailure(seq, outage);
			}
		}
	}

	private trackPollFailure(seq: number, outage: number) {
		// A failure says nothing once a later page has arrived, or once the WebSocket
		// is back, even if it closed again since.
		if (seq < this.pageFloor || this.pollTimer === null || outage !== this.outage) return;
		this.pollFailures++;
		if (this.pollFailures >= MAX_POLL_FAILURES) {
			// Stop hammering a dead REST API, but keep the WS reconnect loop
			// running so recovery happens automatically when the indexer restarts.
			this.stopPolling();
			this.status = 'disconnected';
		}
	}

	/** Fetch the most recent operations from the REST API, or null if the request fails. */
	private async fetchLatest(): Promise<UserOperation[] | null> {
		const signal = this.abort?.signal;
		try {
			const res = await fetch(`${indexerUrl()}/api/operations?limit=${PAGE_SIZE}`, { signal });
			if (!res.ok) return null;
			const body: { data: UserOperation[] } = await res.json();
			return body.data;
		} catch {
			return null;
		}
	}

	/**
	 * Load the newest page on connect, on reconnect, and on a resync message.
	 * If REST fails during a resync, closing the socket hands recovery to the
	 * polling and reconnect path.
	 */
	private async refresh() {
		const seq = ++this.pageSeq;
		const ws = this.ws;
		const page = await this.fetchLatest();
		if (seq < this.pageFloor) return;
		if (page === null) {
			if (this.resyncing && ws !== null && ws === this.ws) ws.close();
			return;
		}
		this.applyLatest(page, seq);
	}

	/**
	 * Show a page of the newest operations. It decides every row it reaches down to,
	 * because a reorg can drop or move operations with no message to say so. Only rows
	 * that came over the WebSocket after it was asked for are newer than it, and stay.
	 */
	private applyLatest(page: UserOperation[], seq: number) {
		const oldest = page.length < PAGE_SIZE ? undefined : page.at(-1);
		const reached = (o: UserOperation) => !oldest || !isBelow(o, oldest);
		this.operations = this.operations.filter((o) =>
			reached(o) ? (this.arrivedAt.get(o) ?? -1) >= seq : !this.resyncing
		);
		const newer = new Set(this.operations.filter(reached).map((o) => o.userOpHash));
		for (const op of page) {
			if (!newer.has(op.userOpHash)) this.addOperation(op);
		}
		if (this.resyncing) {
			this.resyncing = false;
			this.reconnectDelay = RECONNECT_DELAY;
		}
		this.pageFloor = seq;
		this.pages += 1;
	}

	// --- stats ---

	private startStatsRefresh() {
		if (this.statsTimer !== null) return; // Already running.
		this.statsFailures = 0;
		this.fetchStats();
		this.statsTimer = setInterval(() => this.fetchStats(), STATS_REFRESH_INTERVAL);
	}

	private stopStatsRefresh() {
		if (this.statsTimer !== null) {
			clearInterval(this.statsTimer);
			this.statsTimer = null;
		}
	}

	private async fetchStats() {
		const signal = this.abort?.signal;
		try {
			const res = await fetch(indexerUrl() + '/api/stats', { signal });
			if (!res.ok) {
				this.trackStatsFailure();
				return;
			}
			this.statsFailures = 0;
			this.stats = (await res.json()) as IndexerStats;
		} catch {
			// Ignore AbortError from disconnect(); track real failures.
			if (!signal?.aborted) {
				this.trackStatsFailure();
			}
		}
	}

	private trackStatsFailure() {
		this.stats = null;
		this.statsFailures++;
		if (this.statsFailures >= MAX_POLL_FAILURES) {
			this.stopStatsRefresh();
		}
	}

	// --- shared ---

	/**
	 * Insert newest-first by chain position, in place of any row for the same
	 * operation. REST pages and live messages interleave (initial load, resync,
	 * polling), so arrival order is not chain order.
	 */
	private addOperation(op: UserOperation) {
		const next = this.operations.filter((o) => o.userOpHash !== op.userOpHash);
		const at = next.findIndex((o) => isBelow(o, op));
		next.splice(at === -1 ? next.length : at, 0, op);
		this.operations = next.slice(0, MAX_OPERATIONS);
	}
}

/** Whether the chain ran `a` before `b`, which puts it lower in the table. */
function isBelow(a: UserOperation, b: UserOperation): boolean {
	return (
		a.blockNumber < b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex < b.logIndex)
	);
}

export const feed = new IndexerFeed();
