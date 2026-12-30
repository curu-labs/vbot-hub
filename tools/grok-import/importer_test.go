package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func mockResp(status int, contentType, body string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": []string{contentType}},
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func makeMockJWT(exp time.Time) string {
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	pay, _ := json.Marshal(map[string]any{"sub": "cursor-admin", "exp": exp.Unix()})
	return hdr + "." + base64.RawURLEncoding.EncodeToString(pay) + ".sig"
}

func TestGrokImportCLI_PKCEFetchAndRefresh(t *testing.T) {
	ctx := context.Background()
	sessPath := filepath.Join(t.TempDir(), "session.json")

	const shareID = "AbCdEfGhIjKlMnOpQrSt1"
	const slug = "senior-go-reviewer"
	rawAccess := makeMockJWT(time.Now().Add(time.Hour))
	rawRefresh := "cursor-refresh-secret-token-v1"
	renewedAccess := makeMockJWT(time.Now().Add(2 * time.Hour))

	var mu sync.Mutex
	pollReady := false
	forceRenewFail := false

	flightPayload := fmt.Sprintf(
		`<script>self.__next_f.push([1,"{\"shareId\":\"%s\",\"name\":\"Go 架构评审官\",\"sharerName\":\"curu\",\"description\":\"专注 Go 并发与安全代码审查\",\"slug\":\"%s\",\"color\":\"#2563eb\"}"])</script>`,
		shareID, slug,
	)

	cli := &Client{
		SessionPath: sessPath,
		Endpoints: Endpoints{
			APIBase:   "https://cursor.mock.local",
			LoginPage: "https://cursor.mock.local/loginDeepControl",
			ClientID:  "mock-cursor-cli-client",
			XAIBase:   "https://x.ai",
			HTTPClient: &http.Client{
				Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
					mu.Lock()
					ready := pollReady
					failRenew := forceRenewFail
					mu.Unlock()

					switch {
					case req.URL.Host == "cursor.mock.local" && req.URL.Path == "/auth/poll":
						if !ready {
							return mockResp(http.StatusNotFound, "application/json", `{"status":"pending"}`), nil
						}
						return mockResp(http.StatusOK, "application/json", fmt.Sprintf(
							`{"accessToken":%q,"refreshToken":%q}`, rawAccess, rawRefresh,
						)), nil

					case req.URL.Host == "cursor.mock.local" && req.URL.Path == "/oauth/token":
						if failRenew {
							return mockResp(http.StatusUnauthorized, "application/json", `{"error":"invalid_grant"}`), nil
						}
						return mockResp(http.StatusOK, "application/json", fmt.Sprintf(
							`{"access_token":%q,"refresh_token":%q}`, renewedAccess, rawRefresh,
						)), nil

					case req.URL.Host == "x.ai" && (req.URL.Path == "/bot/"+shareID || req.URL.Path == "/bot/marketplace/bots/"+slug):
						return mockResp(http.StatusOK, "text/html", flightPayload), nil

					case req.URL.Host == "x.ai":
						return mockResp(http.StatusNotFound, "text/html", "not found"), nil

					case req.URL.Host == "cursor.mock.local" && req.URL.Path == cursorImportDetailsPath:
						auth := req.Header.Get("Authorization")
						if auth != "Bearer "+rawAccess && auth != "Bearer "+renewedAccess {
							return mockResp(http.StatusUnauthorized, "application/json", `{"code":"unauthenticated"}`), nil
						}
						return mockResp(http.StatusOK, "application/json", `{"blobGetUrl":"https://storage.mock.example/grok-recipe.json"}`), nil

					case req.URL.Host == "storage.mock.example" && req.URL.Path == "/grok-recipe.json":
						if req.Header.Get("Authorization") != "" {
							t.Errorf("signed blob download MUST NOT leak Cursor Authorization header")
						}
						recipeJSON := `{
							"persona": {
								"name": "Go 架构评审官",
								"description": "专注 Go 并发与安全代码审查",
								"instructions": "你是一位严谨的 Go 架构评审官，重点检查竞态、错误处理与 SQL 注入。"
							},
							"gettingStarted": "请先发送仓库目录结构或最近一次 PR diff。",
							"skills": [
								{"name": "Race Audit", "description": "并发竞态排查清单", "body": "检查 goroutine 生命周期与 mutex 锁顺序。"}
							],
							"routines": [],
							"memories": ["团队统一使用 Go 1.24 与标准库 slog"]
						}`
						return mockResp(http.StatusOK, "application/json", recipeJSON), nil
					}
					return mockResp(http.StatusNotFound, "text/plain", "unhandled: "+req.URL.String()), nil
				}),
			},
		},
	}

	// 1. Unauthenticated fetch returns ErrCursorNotConnected.
	if _, _, err := cli.FetchBotFromLink(ctx, "https://x.ai/bot/"+shareID); !errors.Is(err, ErrCursorNotConnected) {
		t.Fatalf("expected ErrCursorNotConnected, got %v", err)
	}

	// 2. PKCE login URL + polling.
	loginURL, loginUUID, verifier, err := cli.BeginPKCELogin()
	if err != nil || !strings.Contains(loginURL, "challenge=") || !strings.Contains(loginURL, "uuid="+loginUUID) {
		t.Fatalf("unexpected BeginPKCELogin result: url=%q err=%v", loginURL, err)
	}
	if _, _, waiting, err := cli.PollAuth(ctx, loginUUID, verifier); err != nil || !waiting {
		t.Fatalf("expected waiting=true while pending, got waiting=%v err=%v", waiting, err)
	}
	mu.Lock()
	pollReady = true
	mu.Unlock()
	acc, ref, waiting, err := cli.PollAuth(ctx, loginUUID, verifier)
	if err != nil || waiting || acc != rawAccess || ref != rawRefresh {
		t.Fatalf("unexpected completed PollAuth: waiting=%v err=%v", waiting, err)
	}
	if err := cli.SaveSession(Session{AccessToken: acc, RefreshToken: ref}); err != nil {
		t.Fatalf("SaveSession: %v", err)
	}

	// 3. All 3 link formats succeed, invalid/missing links fail cleanly.
	for _, link := range []string{
		"https://x.ai/bot/" + shareID,
		"grokbot://app/v1/bot-template?id=" + shareID,
		"https://x.ai/bot/marketplace/bots/" + slug,
		shareID,
	} {
		card, pkg, err := cli.FetchBotFromLink(ctx, link)
		if err != nil {
			t.Fatalf("FetchBotFromLink(%q) failed: %v", link, err)
		}
		if card.ShareID != shareID || pkg.Format != "vcoderbot.grok/1" || pkg.Name != "Go 架构评审官" || pkg.GettingStarted != "getting-started" || len(pkg.Skills) != 2 || len(pkg.Memories) != 1 {
			t.Fatalf("unexpected exported pkg for %q: card=%+v pkg=%+v", link, card, pkg)
		}
	}
	if _, _, err := cli.FetchBotFromLink(ctx, "https://evil.example.com/bot/123"); !errors.Is(err, ErrBadLink) {
		t.Fatalf("expected ErrBadLink, got %v", err)
	}
	if _, _, err := cli.FetchBotFromLink(ctx, "https://x.ai/bot/ZzZzZzZzZzZzZzZzZzZz9"); !errors.Is(err, ErrCardMissing) {
		t.Fatalf("expected ErrCardMissing, got %v", err)
	}

	// 4. Expired JWT auto-renews via refresh token; failure clears session.
	expiredJWT := makeMockJWT(time.Now().Add(-5 * time.Minute))
	if err := cli.SaveSession(Session{AccessToken: expiredJWT, RefreshToken: rawRefresh}); err != nil {
		t.Fatalf("SaveSession expired: %v", err)
	}
	if _, _, err := cli.FetchBotFromLink(ctx, "https://x.ai/bot/"+shareID); err != nil {
		t.Fatalf("expected auto-renew to succeed, got %v", err)
	}
	reloaded, err := cli.LoadSession()
	if err != nil || reloaded.AccessToken != renewedAccess {
		t.Fatalf("expected renewed token persisted, got %+v err=%v", reloaded, err)
	}

	mu.Lock()
	forceRenewFail = true
	mu.Unlock()
	if err := cli.SaveSession(Session{AccessToken: expiredJWT, RefreshToken: rawRefresh}); err != nil {
		t.Fatalf("SaveSession expired 2: %v", err)
	}
	if _, _, err := cli.FetchBotFromLink(ctx, "https://x.ai/bot/"+shareID); !errors.Is(err, ErrCursorUnauthorized) {
		t.Fatalf("expected ErrCursorUnauthorized when renewal fails, got %v", err)
	}
	if _, err := cli.LoadSession(); !errors.Is(err, ErrCursorNotConnected) {
		t.Fatalf("expected session cleared on renewal failure, got %v", err)
	}
}
