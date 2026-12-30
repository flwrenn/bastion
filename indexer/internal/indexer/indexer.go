package indexer

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/flwrenn/bastion/indexer/internal/db"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Service struct {
	cfg                          Config
	pool                         *pgxpool.Pool
	rpc                          *rpcClient
	entryPoint                   string
	blockTimestampCache          map[string]cachedBlockTimestamp
	cacheMu                      sync.RWMutex
	newHeadSubscriptionFactory   func(context.Context, string) (headSubscription, error)
	subscriptionReconnectBackoff time.Duration
	indexOnceFunc                func(context.Context) error

	// OnOperationsIndexed is called with the operations a commit newly made
	// canonical. A rescan that finds an operation unchanged does not report
	// it again; a reorg that moves it does, and so does the return of an
	// inclusion that a reorg or cursor trim deleted. Delivery is at most
	// once: a commit whose acknowledgement is lost is not reported. It is
	// safe to leave nil.
	OnOperationsIndexed func([]db.UserOperation)
	// OnOperationsWithdrawn is called after a commit that dropped or changed an
	// operation reported before. Whoever shows operations has to read them
	// again. It runs after OnOperationsIndexed for the same commit, and is safe
	// to leave nil.
	OnOperationsWithdrawn func()
}

// cachedBlockTimestamp is keyed by block hash, so a reorged block at the same
// height never serves the orphan's timestamp. The number orders eviction.
type cachedBlockTimestamp struct {
	number    uint64
	timestamp int64
}

const blockTimestampCacheMaxEntries = 4096

var errInitialBackfillStartBlockRequired = errors.New("initial backfill start block is required")

func New(cfg Config, pool *pgxpool.Pool) (*Service, error) {
	if cfg.RPCURL == "" {
		return nil, fmt.Errorf("RPCURL is required")
	}
	rpcURL, err := normalizeEndpoint(cfg.RPCURL, "http", "https")
	if err != nil {
		return nil, fmt.Errorf("RPCURL: %w", err)
	}
	cfg.RPCURL = rpcURL
	if cfg.PollInterval <= 0 {
		return nil, fmt.Errorf("PollInterval must be greater than 0")
	}
	if cfg.BatchSize == 0 {
		return nil, fmt.Errorf("BatchSize must be greater than 0")
	}
	if cfg.RequestTimeout <= 0 {
		return nil, fmt.Errorf("RequestTimeout must be greater than 0")
	}
	if cfg.RPCConcurrency <= 0 {
		return nil, fmt.Errorf("RPCConcurrency must be greater than 0")
	}
	if cfg.RPCResponseMaxBytes <= 0 {
		return nil, fmt.Errorf("RPCResponseMaxBytes must be greater than 0")
	}
	if cfg.RPCResponseMaxBytes >= math.MaxInt64 {
		return nil, fmt.Errorf("RPCResponseMaxBytes must be less than %d", math.MaxInt64)
	}
	if cfg.RPCMaxRetries <= 0 {
		return nil, fmt.Errorf("RPCMaxRetries must be greater than 0")
	}
	if cfg.RPCMaxRetries > maxRPCMaxRetries {
		return nil, fmt.Errorf("RPCMaxRetries must be at most %d", maxRPCMaxRetries)
	}
	if cfg.RPCRetryBaseDelay <= 0 {
		return nil, fmt.Errorf("RPCRetryBaseDelay must be greater than 0")
	}
	if cfg.RPCRetryMaxDelay <= 0 {
		return nil, fmt.Errorf("RPCRetryMaxDelay must be greater than 0")
	}
	if cfg.RPCRetryBaseDelay > cfg.RPCRetryMaxDelay {
		return nil, fmt.Errorf(
			"RPCRetryBaseDelay (%s) must not exceed RPCRetryMaxDelay (%s)",
			cfg.RPCRetryBaseDelay,
			cfg.RPCRetryMaxDelay,
		)
	}
	if cfg.StateKey == "" {
		return nil, fmt.Errorf("StateKey is required")
	}
	if pool == nil {
		return nil, fmt.Errorf("pool is required")
	}
	if cfg.WSURL != "" {
		normalizedWSURL, err := normalizeEndpoint(cfg.WSURL, "ws", "wss")
		if err != nil {
			return nil, fmt.Errorf("normalize WSURL: %w", err)
		}
		cfg.WSURL = normalizedWSURL
	}

	normalizedEntryPoint, err := normalizeAddress(cfg.EntryPoint)
	if err != nil {
		return nil, fmt.Errorf("normalize entrypoint: %w", err)
	}

	return &Service{
		cfg:  cfg,
		pool: pool,
		rpc: newRPCClient(cfg.RPCURL, cfg.RPCResponseMaxBytes, retryConfig{
			MaxAttempts:    cfg.RPCMaxRetries,
			BaseDelay:      cfg.RPCRetryBaseDelay,
			MaxDelay:       cfg.RPCRetryMaxDelay,
			RequestTimeout: cfg.RequestTimeout,
		}),
		entryPoint:                   normalizedEntryPoint,
		blockTimestampCache:          make(map[string]cachedBlockTimestamp),
		newHeadSubscriptionFactory:   newWebSocketHeadSubscription,
		subscriptionReconnectBackoff: defaultSubscriptionBackoff,
	}, nil
}

func (s *Service) Run(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return nil
	}
	if s.cfg.PollInterval <= 0 {
		return fmt.Errorf("PollInterval must be greater than 0")
	}
	if s.pool == nil {
		return fmt.Errorf("pool is required")
	}
	if s.rpc == nil {
		return fmt.Errorf("rpc client is required")
	}

	runCtx, stopRun := context.WithCancel(ctx)
	defer stopRun()

	runIteration := func() error {
		err := s.runIndexOnce(runCtx)
		if err == nil {
			return nil
		}
		if runCtx.Err() != nil {
			return nil
		}
		if isFatalIndexIterationError(err) {
			return fmt.Errorf("index iteration failed: %w", err)
		}
		slog.Error("index iteration failed", "err", err)
		return nil
	}

	if err := runIteration(); err != nil {
		return err
	}

	ticker := time.NewTicker(s.cfg.PollInterval)
	defer ticker.Stop()
	wakeCh := make(chan struct{}, 1)

	if s.cfg.WSURL != "" {
		slog.Info("starting head subscription", "ws_endpoint", websocketLogEndpoint(s.cfg.WSURL))
		go s.runHeadSubscriptionLoop(runCtx, wakeCh)
	}

	for {
		select {
		case <-runCtx.Done():
			return nil
		case <-ticker.C:
			if err := runIteration(); err != nil {
				return err
			}
		case <-wakeCh:
			if err := runIteration(); err != nil {
				return err
			}
		}
	}
}

func (s *Service) runIndexOnce(ctx context.Context) error {
	if s.indexOnceFunc != nil {
		return s.indexOnceFunc(ctx)
	}

	return s.indexOnce(ctx)
}

func (s *Service) runHeadSubscriptionLoop(ctx context.Context, wakeCh chan<- struct{}) {
	for {
		if ctx.Err() != nil {
			return
		}

		connectCtx, cancelConnect := context.WithTimeout(ctx, s.subscriptionTimeout())
		subscription, err := s.newHeadSubscription(connectCtx)
		cancelConnect()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if s.cfg.WSURL == "" {
				return
			}
			slog.Warn("head subscription connect failed; retrying", "err", hideKeyIn(err, s.cfg.WSURL))
			if !sleepContext(ctx, s.subscriptionBackoff()) {
				return
			}
			continue
		}

		slog.Info("head subscription connected")

		err = s.consumeHeadSubscription(ctx, subscription, wakeCh)
		closeErr := subscription.Close()
		if closeErr != nil && ctx.Err() == nil {
			slog.Warn("head subscription close failed", "err", closeErr)
		}

		if ctx.Err() != nil {
			return
		}

		if err != nil {
			slog.Warn("head subscription disconnected; reconnecting", "err", hideKeyIn(err, s.cfg.WSURL))
		}
		if !sleepContext(ctx, s.subscriptionBackoff()) {
			return
		}
	}
}

// subscriptionTimeout bounds each wait on the WebSocket endpoint: for the
// connection to open, and for a pong. It is also the time between pings.
func (s *Service) subscriptionTimeout() time.Duration {
	if s.cfg.RequestTimeout <= 0 {
		return defaultRequestTimeout
	}

	return s.cfg.RequestTimeout
}

func websocketLogEndpoint(wsURL string) string {
	parsed, err := url.Parse(wsURL)
	if err != nil || parsed.Host == "" {
		return "invalid"
	}

	scheme := strings.ToLower(parsed.Scheme)
	if scheme == "" {
		return parsed.Host
	}

	return scheme + "://" + parsed.Host
}

func (s *Service) subscriptionBackoff() time.Duration {
	if s.subscriptionReconnectBackoff <= 0 {
		return defaultSubscriptionBackoff
	}

	return s.subscriptionReconnectBackoff
}

func (s *Service) newHeadSubscription(ctx context.Context) (headSubscription, error) {
	factory := s.newHeadSubscriptionFactory
	if factory == nil {
		factory = newWebSocketHeadSubscription
	}

	return factory(ctx, s.cfg.WSURL)
}

func (s *Service) consumeHeadSubscription(ctx context.Context, subscription headSubscription, wakeCh chan<- struct{}) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	go s.pingHeadSubscription(ctx, cancel, subscription)

	for {
		if err := subscription.Next(ctx); err != nil {
			if cause := context.Cause(ctx); cause != nil {
				return cause
			}
			return err
		}

		select {
		case wakeCh <- struct{}{}:
		default:
		}
	}
}

// pingHeadSubscription cancels ctx once the peer stops answering pings. A
// plain read deadline would not do: a chain that produces no block for a while
// looks the same as a dead connection.
func (s *Service) pingHeadSubscription(ctx context.Context, cancel context.CancelCauseFunc, subscription headSubscription) {
	timeout := s.subscriptionTimeout()
	for sleepContext(ctx, timeout) {
		pingCtx, stop := context.WithTimeout(ctx, timeout)
		err := subscription.Ping(pingCtx)
		stop()
		if err != nil {
			cancel(err)
			return
		}
	}
}

func sleepContext(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func isFatalIndexIterationError(err error) bool {
	return errors.Is(err, errInitialBackfillStartBlockRequired)
}

func (s *Service) indexOnce(ctx context.Context) error {
	cursor, hasCursor, err := db.GetStateUint64(ctx, s.pool, s.cfg.StateKey)
	if err != nil {
		return fmt.Errorf("load cursor: %w", err)
	}
	if err := s.validateInitialBackfillConfig(hasCursor); err != nil {
		return err
	}

	safeHead, hasSafeHead, err := s.safeHead(ctx)
	if err != nil {
		return fmt.Errorf("fetch safe head: %w", err)
	}
	if !hasSafeHead {
		slog.Debug("indexer idle", "reason", "no_safe_head_yet")
		return nil
	}

	if hasCursor && cursor > safeHead {
		delta := cursor - safeHead
		if !s.cfg.AllowCursorTrim {
			slog.Warn(
				"cursor ahead of safe head; skipping iteration",
				"cursor",
				cursor,
				"safe_head",
				safeHead,
				"delta",
				delta,
			)
			return nil
		}

		from := s.rewindFrom(safeHead)
		if from > safeHead {
			// The safe head is below the start block: delete every row and
			// leave nothing to rescan until the chain grows back.
			slog.Warn("cursor ahead of safe head, which is below the start block; deleting all rows",
				"cursor", cursor, "safe_head", safeHead, "start_block", s.cfg.StartBlock)
			changes, err := db.ReplaceEventsFromBlock(ctx, s.pool, s.cfg.StateKey, safeHead+1, safeHead, nil, nil, nil)
			if err != nil {
				return fmt.Errorf("trim rows above safe head %d: %w", safeHead, err)
			}
			s.report(changes)
			return nil
		}
		// One transaction deletes every row from `from` up, including those
		// above the safe head, and moves the cursor back to the safe head.
		slog.Warn(
			"cursor ahead of safe head; trimming future rows",
			"cursor",
			cursor,
			"safe_head",
			safeHead,
			"delta",
			delta,
			"resync_from",
			from,
		)
		return s.indexRange(ctx, from, safeHead)
	}

	from, to, ok := s.planScanRange(cursor, hasCursor, safeHead)
	if !ok {
		slog.Debug("indexer idle", "safe_head", safeHead, "cursor", cursor, "has_cursor", hasCursor)
		return nil
	}

	initialBackfill := !hasCursor
	if initialBackfill {
		slog.Info("starting historical backfill", "from", from, "to", to)
	}

	totalBlocks := to - from + 1
	processedBlocks := uint64(0)
	batchIndex := uint64(0)

	for batchFrom := from; batchFrom <= to; {
		batchTo := batchFrom + s.cfg.BatchSize - 1
		if batchTo < batchFrom {
			batchTo = to
		}
		// The rewound blocks [from, cursor] are replaced in the same
		// transaction as the first new block, so a failure part way through
		// the rewind leaves the stored rows and cursor as they were.
		if hasCursor && batchFrom == from && batchTo <= cursor {
			batchTo = cursor + 1
		}
		if batchTo > to {
			batchTo = to
		}
		batchIndex++

		if err := s.indexRange(ctx, batchFrom, batchTo); err != nil {
			return err
		}

		if initialBackfill {
			processedBlocks += batchTo - batchFrom + 1
			remainingBlocks := totalBlocks - processedBlocks
			if remainingBlocks == 0 {
				slog.Info(
					"historical backfill complete",
					"batches",
					batchIndex,
					"processed_blocks",
					processedBlocks,
					"total_blocks",
					totalBlocks,
				)
			} else {
				slog.Debug(
					"historical backfill progress",
					"batch",
					batchIndex,
					"processed_blocks",
					processedBlocks,
					"total_blocks",
					totalBlocks,
					"remaining_blocks",
					remainingBlocks,
				)
			}
		}

		if batchTo == to {
			break
		}
		batchFrom = batchTo + 1
	}

	return nil
}

func (s *Service) safeHead(ctx context.Context) (uint64, bool, error) {
	if err := ctx.Err(); err != nil {
		return 0, false, err
	}

	latest, err := s.rpc.latestBlockNumber(ctx)
	if err != nil {
		return 0, false, err
	}

	if latest < s.cfg.Confirmations {
		return 0, false, nil
	}

	return latest - s.cfg.Confirmations, true, nil
}

// rewindFrom is the first block a pass rescans when block was the last one
// indexed: ReorgWindow blocks back, but never below INDEXER_START_BLOCK.
func (s *Service) rewindFrom(block uint64) uint64 {
	from := uint64(0)
	if block > s.cfg.ReorgWindow {
		from = block - s.cfg.ReorgWindow
	}
	if s.cfg.HasStartBlock && from < s.cfg.StartBlock {
		from = s.cfg.StartBlock
	}
	return from
}

func (s *Service) planScanRange(cursor uint64, hasCursor bool, safeHead uint64) (uint64, uint64, bool) {
	var from uint64
	if hasCursor {
		if cursor > safeHead {
			cursor = safeHead
		}
		if cursor >= safeHead {
			return 0, 0, false
		}
		from = s.rewindFrom(cursor)
	} else if s.cfg.HasStartBlock {
		from = s.cfg.StartBlock
	} else {
		return 0, 0, false
	}

	if from > safeHead {
		return 0, 0, false
	}

	return from, safeHead, true
}

func (s *Service) validateInitialBackfillConfig(hasCursor bool) error {
	if hasCursor {
		return nil
	}
	if s.cfg.HasStartBlock {
		return nil
	}

	return fmt.Errorf(
		"%w: INDEXER_START_BLOCK is required on first run when no cursor exists",
		errInitialBackfillStartBlockRequired,
	)
}

// fetchLogs reads the EntryPoint logs of [fromBlock, toBlock] in requests of
// at most BatchSize blocks.
func (s *Service) fetchLogs(ctx context.Context, fromBlock uint64, toBlock uint64) ([]rpcLog, error) {
	var logs []rpcLog
	refused := uint64(math.MaxUint64)
	for chunkFrom := fromBlock; ; {
		chunkTo := chunkFrom + s.cfg.BatchSize - 1
		if chunkTo > toBlock || chunkTo < chunkFrom {
			chunkTo = toBlock
		}
		chunk, err := s.fetchLogChunk(ctx, chunkFrom, chunkTo, &refused)
		if err != nil {
			return nil, err
		}
		logs = append(logs, chunk...)
		if chunkTo == toBlock {
			return logs, nil
		}
		chunkFrom = chunkTo + 1
	}
}

// fetchLogChunk halves the range when its response is too large, or when the
// provider refuses it. Providers limit the range of a request and share no error
// code that says so. refused is the narrowest toBlock-fromBlock refused so far:
// a range as wide is halved without asking again.
func (s *Service) fetchLogChunk(ctx context.Context, fromBlock uint64, toBlock uint64, refused *uint64) ([]rpcLog, error) {
	if toBlock-fromBlock < *refused {
		logs, err := s.rpc.getLogs(
			ctx,
			s.entryPoint,
			[]string{
				userOperationEventTopic,
				accountDeployedTopic,
				userOperationRevertReasonTopic,
			},
			fromBlock,
			toBlock,
		)
		if err == nil {
			return logs, nil
		}
		if fromBlock == toBlock || !isRPCResponseTooLarge(err) && !isRPCRefusal(err) {
			return nil, fmt.Errorf("fetch logs [%d,%d]: %w", fromBlock, toBlock, err)
		}
		if isRPCRefusal(err) {
			*refused = toBlock - fromBlock
			slog.Debug("eth_getLogs refused; halving the range", "from", fromBlock, "to", toBlock, "err", err)
		}
	}
	mid := fromBlock + (toBlock-fromBlock)/2
	left, err := s.fetchLogChunk(ctx, fromBlock, mid, refused)
	if err != nil {
		return nil, err
	}
	right, err := s.fetchLogChunk(ctx, mid+1, toBlock, refused)
	if err != nil {
		return nil, err
	}
	return append(left, right...), nil
}

// indexRange stores the canonical events of [fromBlock, toBlock] in place of
// every stored row from fromBlock up, and moves the cursor to toBlock, in one
// transaction. When a logged userOp is already stored below fromBlock, it
// starts over from that block instead (never below the start block).
func (s *Service) indexRange(ctx context.Context, fromBlock uint64, toBlock uint64) error {
	if fromBlock > toBlock {
		return fmt.Errorf("invalid block range: from %d > to %d", fromBlock, toBlock)
	}

	logs, err := s.fetchLogs(ctx, fromBlock, toBlock)
	if err != nil {
		return err
	}

	// Filter out removed logs; group by topic0 so we can dispatch each to its
	// specialized decoder and enrich UserOps in-memory before broadcast.
	// A provider can return the same log twice; the copies are one event.
	var (
		activeUserOpLogs []rpcLog
		activeDeployLogs []rpcLog
		activeRevertLogs []rpcLog
	)
	seenLogs := make(map[string]struct{}, len(logs))
	for i := range logs {
		if logs[i].Removed {
			continue
		}
		if len(logs[i].Topics) == 0 {
			continue
		}
		logKey := strings.ToLower(logs[i].BlockHash + "/" + logs[i].TransactionHash + "/" + logs[i].LogIndex)
		if _, ok := seenLogs[logKey]; ok {
			continue
		}
		seenLogs[logKey] = struct{}{}
		switch strings.ToLower(logs[i].Topics[0]) {
		case userOperationEventTopic:
			activeUserOpLogs = append(activeUserOpLogs, logs[i])
		case accountDeployedTopic:
			activeDeployLogs = append(activeDeployLogs, logs[i])
		case userOperationRevertReasonTopic:
			activeRevertLogs = append(activeRevertLogs, logs[i])
		default:
			// Unknown topic — ignore. Should not happen given the RPC filter
			// but defensive against provider bugs.
			slog.Warn("unknown log topic from eth_getLogs", "topic0", logs[i].Topics[0])
		}
	}

	// Collect all logs that need tx metadata / block timestamps.
	allActive := make([]rpcLog, 0, len(activeUserOpLogs)+len(activeDeployLogs)+len(activeRevertLogs))
	allActive = append(allActive, activeUserOpLogs...)
	allActive = append(allActive, activeDeployLogs...)
	allActive = append(allActive, activeRevertLogs...)

	txMetaByHash := make(map[string]map[string][]operationMeta)
	blockTimestamps := make(map[string]int64)
	if len(allActive) > 0 {
		if s.cfg.EnableTxEnrichment {
			// Only UserOp logs need tx metadata enrichment (target / calldata).
			// The other two event types don't use the per-op target lookup, so
			// we narrow the tx-fetch set to the UserOp logs to avoid wasting RPC.
			txMetaByHash, err = s.loadTransactionOperationMeta(ctx, activeUserOpLogs)
			if err != nil {
				return fmt.Errorf("load transaction metadata: %w", err)
			}
		}

		// Block timestamps are needed for all three event types.
		blockTimestamps, err = s.loadBlockTimestamps(ctx, allActive)
		if err != nil {
			return fmt.Errorf("load block timestamps: %w", err)
		}
	}

	operations := make([]db.UserOperation, 0, len(activeUserOpLogs))
	for i := range activeUserOpLogs {
		log := activeUserOpLogs[i]

		event, err := decodeUserOperationEventLog(log)
		if err != nil {
			return fmt.Errorf(
				"decode user operation event tx %s block %s log_index %s: %w",
				log.TransactionHash, log.BlockNumber, log.LogIndex, err,
			)
		}

		blockTimestamp, ok := blockTimestamps[strings.ToLower(log.BlockHash)]
		if !ok {
			return fmt.Errorf("missing timestamp for block %d (%s)", event.BlockNumber, log.BlockHash)
		}

		meta := popOperationMeta(txMetaByHash, event.TxHashHex, event.Sender, event.Nonce)

		blockNumberInt64, err := toInt64(event.BlockNumber)
		if err != nil {
			return fmt.Errorf("convert block number %d: %w", event.BlockNumber, err)
		}

		operations = append(operations, db.UserOperation{
			UserOpHash:     event.UserOpHash,
			Sender:         event.Sender,
			Paymaster:      event.Paymaster,
			Target:         meta.Target,
			Calldata:       meta.Calldata,
			Nonce:          event.Nonce,
			Success:        event.Success,
			ActualGasCost:  event.ActualGasCost,
			ActualGasUsed:  event.ActualGasUsed,
			TxHash:         event.TxHash,
			BlockNumber:    blockNumberInt64,
			BlockTimestamp: blockTimestamp,
			LogIndex:       event.LogIndex,
		})
	}

	// EntryPoint consumes the nonce, so a userOpHash appears at most once on a
	// canonical chain. Seeing it in two distinct logs means they came from two
	// forks: the chain reorged between two eth_getLogs chunks.
	blockByOp := make(map[string]int64, len(operations))
	for i := range operations {
		key := string(operations[i].UserOpHash)
		if block, ok := blockByOp[key]; ok {
			return fmt.Errorf("userOp %x is logged at blocks %d and %d; the chain reorged during the scan",
				operations[i].UserOpHash, block, operations[i].BlockNumber)
		}
		blockByOp[key] = operations[i].BlockNumber
	}

	// A userOp stored below fromBlock and logged again here proves the fork
	// reaches at least that deep, so the commit rescans from the stored block.
	// Otherwise an orphan read mid-scan could delete a canonical row that no
	// later rewind reaches.
	if len(operations) > 0 {
		hashes := make([][]byte, len(operations))
		for i := range operations {
			hashes[i] = operations[i].UserOpHash
		}
		lowest, found, err := db.LowestStoredBlockBelow(ctx, s.pool, hashes, fromBlock)
		if err != nil {
			return err
		}
		if found && s.cfg.HasStartBlock && lowest < s.cfg.StartBlock {
			lowest = s.cfg.StartBlock
		}
		if found && lowest < fromBlock {
			slog.Warn("re-included userOp is stored below the rescan; rescanning from its block",
				"from", fromBlock, "to", toBlock, "rescan_from", lowest)
			return s.indexRange(ctx, lowest, toBlock)
		}
	}

	deployments := make([]db.AccountDeployment, 0, len(activeDeployLogs))
	for i := range activeDeployLogs {
		log := activeDeployLogs[i]

		event, err := decodeAccountDeployedLog(log)
		if err != nil {
			return fmt.Errorf(
				"decode account deployed event tx %s block %s log_index %s: %w",
				log.TransactionHash, log.BlockNumber, log.LogIndex, err,
			)
		}

		blockTimestamp, ok := blockTimestamps[strings.ToLower(log.BlockHash)]
		if !ok {
			return fmt.Errorf("missing timestamp for block %d (%s)", event.BlockNumber, log.BlockHash)
		}

		blockNumberInt64, err := toInt64(event.BlockNumber)
		if err != nil {
			return fmt.Errorf("convert block number %d: %w", event.BlockNumber, err)
		}

		deployments = append(deployments, db.AccountDeployment{
			UserOpHash:     event.UserOpHash,
			Sender:         event.Sender,
			Factory:        event.Factory,
			Paymaster:      event.Paymaster,
			TxHash:         event.TxHash,
			BlockNumber:    blockNumberInt64,
			BlockTimestamp: blockTimestamp,
			LogIndex:       event.LogIndex,
		})
	}

	reverts := make([]db.UserOperationRevert, 0, len(activeRevertLogs))
	for i := range activeRevertLogs {
		log := activeRevertLogs[i]

		event, err := decodeUserOperationRevertReasonLog(log)
		if err != nil {
			return fmt.Errorf(
				"decode user operation revert reason event tx %s block %s log_index %s: %w",
				log.TransactionHash, log.BlockNumber, log.LogIndex, err,
			)
		}

		blockTimestamp, ok := blockTimestamps[strings.ToLower(log.BlockHash)]
		if !ok {
			return fmt.Errorf("missing timestamp for block %d (%s)", event.BlockNumber, log.BlockHash)
		}

		blockNumberInt64, err := toInt64(event.BlockNumber)
		if err != nil {
			return fmt.Errorf("convert block number %d: %w", event.BlockNumber, err)
		}

		reverts = append(reverts, db.UserOperationRevert{
			UserOpHash:     event.UserOpHash,
			Sender:         event.Sender,
			Nonce:          event.Nonce,
			RevertReason:   event.RevertReason,
			TxHash:         event.TxHash,
			BlockNumber:    blockNumberInt64,
			BlockTimestamp: blockTimestamp,
			LogIndex:       event.LogIndex,
		})
	}

	// Enrichment pass: join deployments and reverts onto UserOperations by
	// user_op_hash so the broadcast payload already carries the denormalized
	// fields. Map keys are the raw 32-byte hash stringified (string([]byte) —
	// the canonical Go pattern for byte-slice keys), giving byte-equality
	// lookup without the cost of hex encoding.
	if len(operations) > 0 && (len(deployments) > 0 || len(reverts) > 0) {
		deployedByHash := make(map[string]struct{}, len(deployments))
		for i := range deployments {
			deployedByHash[string(deployments[i].UserOpHash)] = struct{}{}
		}
		revertByHash := make(map[string][]byte, len(reverts))
		for i := range reverts {
			revertByHash[string(reverts[i].UserOpHash)] = reverts[i].RevertReason
		}
		for i := range operations {
			key := string(operations[i].UserOpHash)
			if _, ok := deployedByHash[key]; ok {
				operations[i].AccountDeployed = true
			}
			if reason, ok := revertByHash[key]; ok {
				operations[i].RevertReason = reason
			}
		}
	}

	changes, err := db.ReplaceEventsFromBlock(
		ctx,
		s.pool,
		s.cfg.StateKey,
		fromBlock,
		toBlock,
		operations,
		deployments,
		reverts,
	)
	if err != nil {
		return fmt.Errorf("persist range [%d,%d]: %w", fromBlock, toBlock, err)
	}

	slog.Info(
		"indexed block range",
		"from", fromBlock,
		"to", toBlock,
		"user_ops", len(operations),
		"new_user_ops", len(changes.Added),
		"deployments", len(deployments),
		"reverts", len(reverts),
	)

	s.report(changes)
	return nil
}

func (s *Service) report(changes db.Changes) {
	if len(changes.Added) > 0 && s.OnOperationsIndexed != nil {
		s.OnOperationsIndexed(changes.Added)
	}
	if changes.Withdrawn && s.OnOperationsWithdrawn != nil {
		s.OnOperationsWithdrawn()
	}
}

func (s *Service) loadTransactionOperationMeta(ctx context.Context, logs []rpcLog) (map[string]map[string][]operationMeta, error) {
	result := make(map[string]map[string][]operationMeta)

	txHashes := make(map[string]string)
	for i := range logs {
		log := logs[i]
		normalizedTxHash := strings.ToLower(log.TransactionHash)
		if _, exists := txHashes[normalizedTxHash]; exists {
			continue
		}
		txHashes[normalizedTxHash] = log.TransactionHash
	}

	type txJob struct {
		normalizedHash string
		rawHash        string
	}

	workerCount := s.cfg.RPCConcurrency
	if workerCount < 1 {
		workerCount = 1
	}
	if workerCount > len(txHashes) {
		workerCount = len(txHashes)
	}
	if workerCount == 0 {
		return result, nil
	}

	jobs := make(chan txJob)
	workerCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var wg sync.WaitGroup
	var mu sync.Mutex
	var firstErr error

	setErr := func(err error) {
		mu.Lock()
		defer mu.Unlock()
		if firstErr != nil {
			return
		}
		firstErr = err
		cancel()
	}

	worker := func() {
		defer wg.Done()
		for job := range jobs {
			if workerCtx.Err() != nil {
				return
			}

			tx, err := s.rpc.getTransactionByHash(workerCtx, job.rawHash)
			if err != nil {
				setErr(fmt.Errorf("load tx %s: %w", job.rawHash, err))
				return
			}

			input, err := decodeHex(tx.Input)
			if err != nil {
				setErr(fmt.Errorf("decode tx input %s: %w", tx.Hash, err))
				return
			}

			calls, err := decodeHandleOpsInput(input)
			if err != nil {
				slog.Debug("transaction input not handleOps or undecodable", "tx_hash", tx.Hash, "err", err)
				mu.Lock()
				result[job.normalizedHash] = map[string][]operationMeta{}
				mu.Unlock()
				continue
			}

			mu.Lock()
			result[job.normalizedHash] = toOperationMetaQueue(calls)
			mu.Unlock()
		}
	}

	for i := 0; i < workerCount; i++ {
		wg.Add(1)
		go worker()
	}

enqueue:
	for normalizedHash, rawHash := range txHashes {
		select {
		case <-workerCtx.Done():
			break enqueue
		case jobs <- txJob{normalizedHash: normalizedHash, rawHash: rawHash}:
		}
	}
	close(jobs)
	wg.Wait()

	if firstErr != nil {
		return nil, firstErr
	}

	return result, nil
}

// loadBlockTimestamps returns the timestamp of each log's block, keyed by
// lower-case block hash.
func (s *Service) loadBlockTimestamps(ctx context.Context, logs []rpcLog) (map[string]int64, error) {
	result := make(map[string]int64)
	uniqueBlocks := make(map[string]uint64)
	for i := range logs {
		log := logs[i]
		if log.BlockHash == "" {
			return nil, fmt.Errorf("log in tx %s at block %s has no blockHash", log.TransactionHash, log.BlockNumber)
		}
		blockNumber, err := parseHexUint64(log.BlockNumber)
		if err != nil {
			return nil, fmt.Errorf("parse block number %q: %w", log.BlockNumber, err)
		}
		uniqueBlocks[strings.ToLower(log.BlockHash)] = blockNumber
	}

	type blockJob struct {
		hash   string
		number uint64
	}

	missingBlocks := make([]blockJob, 0, len(uniqueBlocks))
	for hash, number := range uniqueBlocks {
		if timestamp, ok := s.getCachedBlockTimestamp(hash); ok {
			result[hash] = timestamp
			continue
		}
		missingBlocks = append(missingBlocks, blockJob{hash: hash, number: number})
	}

	if len(missingBlocks) == 0 {
		return result, nil
	}

	workerCount := s.cfg.RPCConcurrency
	if workerCount < 1 {
		workerCount = 1
	}
	if workerCount > len(missingBlocks) {
		workerCount = len(missingBlocks)
	}

	jobs := make(chan blockJob)
	workerCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	fetched := make(map[string]cachedBlockTimestamp, len(missingBlocks))
	var wg sync.WaitGroup
	var mu sync.Mutex
	var firstErr error

	setErr := func(err error) {
		mu.Lock()
		defer mu.Unlock()
		if firstErr != nil {
			return
		}
		firstErr = err
		cancel()
	}

	worker := func() {
		defer wg.Done()
		for job := range jobs {
			if workerCtx.Err() != nil {
				return
			}

			// Fetching by number checks the logged block against the
			// canonical one: a block replaced after eth_getLogs and before
			// this fetch fails the pass instead of committing an orphan.
			block, err := s.rpc.getBlockByNumber(workerCtx, job.number)
			if err != nil {
				setErr(fmt.Errorf("load block %d (%s): %w", job.number, job.hash, err))
				return
			}
			if !strings.EqualFold(block.Hash, job.hash) {
				setErr(fmt.Errorf("block %d is now %s, not the logged %s; the chain reorged during the scan", job.number, block.Hash, job.hash))
				return
			}

			timestampUint, err := parseHexUint64(block.Timestamp)
			if err != nil {
				setErr(fmt.Errorf("parse block %d timestamp %q: %w", job.number, block.Timestamp, err))
				return
			}
			timestampInt64, err := toInt64(timestampUint)
			if err != nil {
				setErr(fmt.Errorf("convert block %d timestamp %d: %w", job.number, timestampUint, err))
				return
			}

			mu.Lock()
			fetched[job.hash] = cachedBlockTimestamp{number: job.number, timestamp: timestampInt64}
			mu.Unlock()
		}
	}

	for i := 0; i < workerCount; i++ {
		wg.Add(1)
		go worker()
	}

enqueue:
	for i := range missingBlocks {
		select {
		case <-workerCtx.Done():
			break enqueue
		case jobs <- missingBlocks[i]:
		}
	}
	close(jobs)
	wg.Wait()

	if firstErr != nil {
		return nil, firstErr
	}

	s.storeBlockTimestamps(fetched)
	for hash, block := range fetched {
		result[hash] = block.timestamp
	}

	return result, nil
}

func (s *Service) getCachedBlockTimestamp(hash string) (int64, bool) {
	s.cacheMu.RLock()
	defer s.cacheMu.RUnlock()

	block, ok := s.blockTimestampCache[hash]
	return block.timestamp, ok
}

func (s *Service) storeBlockTimestamps(values map[string]cachedBlockTimestamp) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	for hash, block := range values {
		s.blockTimestampCache[hash] = block
	}

	if len(s.blockTimestampCache) <= blockTimestampCacheMaxEntries {
		return
	}

	hashes := make([]string, 0, len(s.blockTimestampCache))
	for hash := range s.blockTimestampCache {
		hashes = append(hashes, hash)
	}
	sort.Slice(hashes, func(i, j int) bool {
		return s.blockTimestampCache[hashes[i]].number < s.blockTimestampCache[hashes[j]].number
	})

	toRemove := len(s.blockTimestampCache) - blockTimestampCacheMaxEntries
	for i := 0; i < toRemove; i++ {
		delete(s.blockTimestampCache, hashes[i])
	}
}

func popOperationMeta(
	txMetaByHash map[string]map[string][]operationMeta,
	txHash string,
	sender []byte,
	nonce string,
) operationMeta {
	txMeta, ok := txMetaByHash[txHash]
	if !ok {
		return operationMeta{}
	}

	key := operationKey(sender, nonce)
	queue := txMeta[key]
	if len(queue) == 0 {
		return operationMeta{}
	}

	meta := queue[0]
	if len(queue) == 1 {
		delete(txMeta, key)
	} else {
		txMeta[key] = queue[1:]
	}

	return meta
}
