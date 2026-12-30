package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/flwrenn/bastion/indexer/internal/api"
	"github.com/flwrenn/bastion/indexer/internal/db"
	"github.com/flwrenn/bastion/indexer/internal/indexer"
	"github.com/joho/godotenv"
)

func main() {
	if err := run(); err != nil {
		slog.Error("fatal", "error", err)
		os.Exit(1)
	}
}

// loadEnvFile sets the variables of a file. Its errors never quote the file,
// which holds keys: the parser's own repeat everything after a mistake.
func loadEnvFile(path string) error {
	err := godotenv.Overload(path)
	var pathErr *fs.PathError
	if err == nil || errors.As(err, &pathErr) {
		return err
	}
	return errors.New("a line is not NAME=value, or a quote is not closed")
}

func run() error {
	// Load .env from the current or parent directory, if present. Missing file
	// is not fatal — production and CI supply env vars through other means.
	// When running via `make dev` the working directory is indexer/, so we
	// also try the repo root to pick up the shared .env there.
	//
	// Overload (not Load) intentionally: local dev's .env is the source of
	// truth. Stale values exported in an earlier shell session (common with
	// set -a; source .env; set +a) would otherwise override what the file
	// currently says and cause confusing "why is my new value not picked up"
	// debugging sessions.
	for _, path := range []string{".env", "../.env"} {
		err := loadEnvFile(path)
		if err == nil {
			slog.Info("loaded env file", "path", path)
			break
		}
		if os.IsNotExist(err) {
			// File missing at this path — try the next candidate silently.
			continue
		}
		// File exists but couldn't be loaded (parse error, permission denied, etc.).
		// Don't abort: the caller may have supplied env through other means. But
		// surface the failure so a malformed .env doesn't get swallowed and turn
		// into a confusing "DATABASE_URL is not set" later.
		slog.Warn("failed to load env file", "path", path, "error", err)
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	port := os.Getenv("PORT")
	if port == "" {
		port = "3001"
	}

	databaseURL := os.Getenv("DATABASE_URL")
	if databaseURL == "" {
		return fmt.Errorf("DATABASE_URL is not set")
	}

	indexerConfig, err := indexer.LoadConfigFromEnv()
	if err != nil {
		return fmt.Errorf("load indexer config: %w", err)
	}

	// Connect to PostgreSQL and run pending migrations.
	// Bounded so the process fails fast if the DB is unreachable.
	startupCtx, startupCancel := context.WithTimeout(ctx, 15*time.Second)
	defer startupCancel()

	pool, err := db.Connect(startupCtx, databaseURL)
	if err != nil {
		return fmt.Errorf("connect to database: %w", err)
	}
	defer pool.Close()

	if err := db.Migrate(startupCtx, pool); err != nil {
		return fmt.Errorf("run migrations: %w", err)
	}

	svc, err := indexer.New(indexerConfig, pool)
	if err != nil {
		return fmt.Errorf("init indexer service: %w", err)
	}

	// WebSocket live feed — broadcasts new operations to connected clients.
	hub := api.NewHub()
	svc.OnOperationsIndexed = hub.Broadcast
	svc.OnOperationsWithdrawn = hub.Resync

	workerResultCh := make(chan error, 1)
	go func() {
		runErr := svc.Run(ctx)
		if runErr != nil {
			cancel()
		}
		workerResultCh <- runErr
	}()

	mux := http.NewServeMux()

	// API routes — CORS enabled for frontend access.
	apiMux := http.NewServeMux()
	apiHandler := api.New(&api.PgStore{Pool: pool})
	apiHandler.Register(apiMux)
	mux.Handle("/api/", api.CORS(apiMux))

	// WebSocket live feed — outside /api/ (upgrade requests don't use CORS).
	mux.HandleFunc("GET /ws", hub.ServeWS)

	// Health endpoints — no CORS (internal probes only).
	// Pattern "GET /{$}" matches only the root path, avoiding a conflict with
	// the "/api/" prefix under Go 1.26+ stricter precedence rules.
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"name":"bastion-indexer","status":"ok"}`)
	})

	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		pingCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := pool.Ping(pingCtx); err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			fmt.Fprintf(w, `{"name":"bastion-indexer","status":"unhealthy","error":%q}`, err.Error())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"name":"bastion-indexer","status":"ok"}`)
	})

	srv := &http.Server{
		Addr:    ":" + port,
		Handler: mux,
	}

	// Shut down gracefully on signal, draining in-flight requests.
	go func() {
		<-ctx.Done()
		slog.Info("shutting down")
		hub.Shutdown()
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer shutdownCancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			slog.Error("shutdown error", "error", err)
		}
	}()

	slog.Info("indexer API listening", "port", port)
	listenErr := srv.ListenAndServe()
	if listenErr != nil && listenErr != http.ErrServerClosed {
		cancel()
	}

	workerErr := <-workerResultCh

	if listenErr != nil && listenErr != http.ErrServerClosed {
		if workerErr != nil {
			return fmt.Errorf("server: %w (indexer worker: %v)", listenErr, workerErr)
		}
		return fmt.Errorf("server: %w", listenErr)
	}

	if workerErr != nil {
		return fmt.Errorf("indexer worker: %w", workerErr)
	}

	return nil
}
