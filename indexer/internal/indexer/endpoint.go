package indexer

import (
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
)

// Providers put the API key in the endpoint's path, query, or user name. The
// functions here keep it out of errors, which end up in the log.

// normalizeEndpoint checks that value is a URL with one of the given schemes.
// Its errors never repeat the value.
func normalizeEndpoint(value string, schemes ...string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(value))
	if err != nil {
		return "", errors.New("not a valid URL")
	}
	if !slices.Contains(schemes, parsed.Scheme) {
		return "", fmt.Errorf("scheme of the URL must be %s", strings.Join(schemes, " or "))
	}
	if parsed.Host == "" {
		return "", errors.New("the URL has no host")
	}

	return parsed.String(), nil
}

// minKeyLength is below the length of any provider's API key, and above that of
// the names they put next to it, such as "ethereum-sepolia".
const minKeyLength = 20

// hideKey removes the endpoint's path, query, and user from text, as they are
// written and unescaped, along with any part of them that can be a key by itself.
func hideKey(text, endpoint string) string {
	parsed, err := url.Parse(endpoint)
	if err != nil {
		return text // normalizeEndpoint lets no such endpoint through.
	}
	user := parsed.User.Username()
	forms := []string{
		parsed.RequestURI(), parsed.EscapedPath(), parsed.Path, parsed.RawQuery,
		url.User(user).String(), user,
	}
	for _, values := range parsed.Query() {
		forms = append(forms, values...)
	}
	var pairs []string
	for _, form := range forms {
		if len(form) > 1 {
			pairs = append(pairs, form, "[redacted]")
		}
	}
	for _, form := range forms {
		for _, part := range strings.FieldsFunc(form, func(r rune) bool { return strings.ContainsRune("/?&=", r) }) {
			if len(part) >= minKeyLength {
				pairs = append(pairs, part, "[redacted]")
			}
		}
	}
	return strings.NewReplacer(pairs...).Replace(text)
}

// hideKeyIn is hideKey for an error, which keeps its cause.
func hideKeyIn(err error, endpoint string) error {
	if err == nil {
		return nil
	}
	return &redactedError{message: hideKey(err.Error(), endpoint), cause: err}
}

type redactedError struct {
	message string
	cause   error
}

func (e *redactedError) Error() string { return e.message }

func (e *redactedError) Unwrap() error { return e.cause }
