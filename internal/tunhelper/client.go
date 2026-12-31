package tunhelper

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// APIError is returned when the privileged TUN helper rejects a request.
type APIError struct {
	StatusCode int
	Message    string
}

func (e *APIError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("tun helper error (HTTP %d)", e.StatusCode)
}

// Client is the narrow loopback HTTP client used by the unprivileged daemon.
type Client struct {
	baseURL string
	token   string
	http    *http.Client
}

// NewClient creates a helper client for a loopback address (e.g. 127.0.0.1:47194).
func NewClient(addr, token string) (*Client, error) {
	addr = strings.TrimSpace(addr)
	addr = strings.TrimPrefix(strings.TrimPrefix(addr, "http://"), "https://")
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("invalid tun helper address %q: %w", addr, err)
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return nil, fmt.Errorf("tun helper address %q must be loopback", addr)
	}
	if port == "" || port == "0" {
		return nil, fmt.Errorf("invalid tun helper port %q", port)
	}
	return &Client{
		baseURL: "http://" + addr,
		token:   strings.TrimSpace(token),
		http:    &http.Client{Timeout: 30 * time.Second},
	}, nil
}

func (c *Client) do(ctx context.Context, method, path string, body any, out any) error {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}
	var errPayload struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(raw, &errPayload)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := errPayload.Error
		if msg == "" {
			msg = strings.TrimSpace(string(raw))
		}
		return &APIError{StatusCode: resp.StatusCode, Message: msg}
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("decode tun helper response: %w", err)
		}
	}
	return nil
}

func (c *Client) Health(ctx context.Context) error {
	return c.do(ctx, http.MethodGet, "/api/tun/health", nil, nil)
}

func (c *Client) Status(ctx context.Context) (Status, error) {
	var st Status
	err := c.do(ctx, http.MethodGet, "/api/tun/status", nil, &st)
	return st, err
}

func (c *Client) Start(ctx context.Context, req StartRequest) (Status, error) {
	var st Status
	err := c.do(ctx, http.MethodPost, "/api/tun/start", req, &st)
	return st, err
}

func (c *Client) Stop(ctx context.Context) (Status, error) {
	var st Status
	err := c.do(ctx, http.MethodPost, "/api/tun/stop", nil, &st)
	return st, err
}

func (c *Client) Shutdown(ctx context.Context) error {
	return c.do(ctx, http.MethodPost, "/api/tun/shutdown", nil, nil)
}

// StatusURL is useful for diagnostics/log messages.
func (c *Client) StatusURL() string {
	u, _ := url.Parse(c.baseURL)
	return u.String()
}
