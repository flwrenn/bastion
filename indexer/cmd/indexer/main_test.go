package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The settings file holds the RPC key and the deployer's private key, and the
// parser quotes the lines after a mistake.
func TestLoadEnvFileErrorsHideTheFile(t *testing.T) {
	for name, content := range map[string]string{
		"typo in a name": "BROKEN?=typo\nRPC_KEY=SECRET\n",
		"open quote":     "RPC_KEY=\"SECRET\nOTHER=x\n",
	} {
		path := filepath.Join(t.TempDir(), "settings")
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		err := loadEnvFile(path)
		if err == nil {
			t.Fatalf("%s: expected an error", name)
		}
		if strings.Contains(err.Error(), "SECRET") {
			t.Errorf("%s: the error shows the file: %v", name, err)
		}
	}

	if err := loadEnvFile(filepath.Join(t.TempDir(), "missing")); !os.IsNotExist(err) {
		t.Errorf("missing file: error = %v, want one that says it does not exist", err)
	}
}
