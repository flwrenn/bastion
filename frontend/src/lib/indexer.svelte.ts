import { env } from '$env/dynamic/public';
export {
	etherscanTx,
	etherscanBlock,
	etherscanAddress,
	formatGasCost,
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
	revertReason?: string;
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
	operations = $state<UserOperation[]>([]);
	stats = $state<IndexerStats | null>(null);
	status = $state<FeedStatus>('disconnected');
	/** Counts the answers from the REST API, so a page can tell a recovery from another retry. */
	answers = $state(0);

	private ws: WebSocket | null = null;
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private statsTimer: ReturnType<typeof setInterval> | null = null;
	private seenHashes = new Set<string>();
	private abort: AbortController | null = null;
	private pollFailures = 0;
	private statsFailures = 0;
	private reconnectDelay = RECONNECT_DELAY;
	/**
	 * Rows shown when the latest resync arrived; null when no resync is
	 * pending. A hole may sit after any of them, so the next fresh REST page
	 * replaces them.
	 */
	private resyncBaseline: Set<string> | null = null;
	/** Number of the latest REST page request. */
	private pageSeq = 0;
	/**
	 * Pages from requests numbered below this are dropped: they began before a
	 * disconnect, the latest resync, or the page that repaired it.
	 */
	private pageFloor = 0;

	/** Open the WebSocket connection and load initial data from REST. */
	connect() {
		this.disconnect(); // Idempotent — tear down any previous session first.
		this.abort = new AbortController();
		this.reconnectDelay = RECONNECT_DELAY;
		this.status = 'connecting';
		this.refresh();
		this.openWS();
		this.startStatsRefresh();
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
				if (this.resyncBaseline === null) this.reconnectDelay = RECONNECT_DELAY;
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
					// The server dropped operations it could not deliver in time.
					this.resyncBaseline = new Set(this.operations.map((o) => o.userOpHash));
					this.pageFloor = this.pageSeq + 1;
					this.refresh();
				} else if (typeof msg.userOpHash === 'string') {
					this.addOperation(msg as UserOperation);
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
		const seq = ++this.pageSeq;
		try {
			const apiUrl = indexerUrl() + '/api/operations';
			const res = await fetch(`${apiUrl}?limit=20`, { signal });
			if (!res.ok) {
				this.trackPollFailure();
				return;
			}
			this.pollFailures = 0;
			this.answers += 1;
			this.startStatsRefresh(); // REST is alive — restart stats if stopped.
			const body: { data: UserOperation[] } = await res.json();
			if (seq >= this.pageFloor) this.applyLatest(body.data, seq);
		} catch {
			// Ignore AbortError from disconnect(); track real failures.
			// Check the captured signal, not this.abort, to avoid races with
			// rapid disconnect/connect replacing the controller.
			if (!signal?.aborted) {
				this.trackPollFailure();
			}
		}
	}

	private trackPollFailure() {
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
			const res = await fetch(`${indexerUrl()}/api/operations?limit=50`, { signal });
			if (!res.ok) return null;
			const body: { data: UserOperation[] } = await res.json();
			this.answers += 1;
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
			if (this.resyncBaseline !== null && ws !== null && ws === this.ws) ws.close();
			return;
		}
		this.applyLatest(page, seq);
	}

	/**
	 * Merge a page of the newest operations. While a resync is pending, the
	 * rows shown before the latest resync are replaced by the page, keeping
	 * live rows that arrived after it and are newer than the page's oldest.
	 */
	private applyLatest(page: UserOperation[], seq: number) {
		const baseline = this.resyncBaseline;
		if (baseline !== null) {
			// Only rows newer than the page's oldest are provably contiguous with it.
			const oldest = page.at(-1);
			const arrived = this.operations.filter(
				(o) =>
					!baseline.has(o.userOpHash) &&
					(oldest === undefined ||
						o.blockNumber > oldest.blockNumber ||
						(o.blockNumber === oldest.blockNumber && o.logIndex > oldest.logIndex))
			);
			this.operations = [];
			this.seenHashes = new Set();
			for (const op of arrived) {
				this.addOperation(op);
			}
			this.resyncBaseline = null;
			this.pageFloor = seq;
			this.reconnectDelay = RECONNECT_DELAY;
		}
		for (const op of page) {
			this.addOperation(op);
		}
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
			this.answers += 1;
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
	 * Insert newest-first by chain position. REST pages and live messages
	 * interleave (initial load, resync, polling), so arrival order is not
	 * chain order.
	 */
	private addOperation(op: UserOperation) {
		if (this.seenHashes.has(op.userOpHash)) return;
		this.seenHashes.add(op.userOpHash);
		const at = this.operations.findIndex(
			(o) =>
				o.blockNumber < op.blockNumber ||
				(o.blockNumber === op.blockNumber && o.logIndex < op.logIndex)
		);
		const next = [...this.operations];
		next.splice(at === -1 ? next.length : at, 0, op);
		this.operations = next.slice(0, MAX_OPERATIONS);
		// Trim the dedup set to avoid unbounded growth.
		if (this.seenHashes.size > MAX_OPERATIONS * 2) {
			const keep = this.operations.map((o) => o.userOpHash);
			this.seenHashes = new Set(keep);
		}
	}
}

export const feed = new IndexerFeed();
