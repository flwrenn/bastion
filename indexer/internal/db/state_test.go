package db

import (
	"context"
	"strings"
	"testing"
)

func TestGetStateRejectsNilPool(t *testing.T) {
	t.Parallel()

	_, _, err := GetState(context.Background(), nil, "cursor")
	if err == nil {
		t.Fatal("expected nil-pool error")
	}
	if !strings.Contains(err.Error(), "pool is required") {
		t.Fatalf("expected pool error, got %v", err)
	}
}
