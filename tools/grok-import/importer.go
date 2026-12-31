package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	DefaultCursorAPIBase     = "https://api2.cursor.sh"
	DefaultCursorLoginPage   = "https://cursor.com/loginDeepControl"
	DefaultCursorCLIClientID = "KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB"
	DefaultXAIBase           = "https://x.ai"
	cursorImportDetailsPath  = "/aiserver.v1.GrokBotService/GetGrokBotTemplateImportDetails"
	SignInWindow             = 10 * time.Minute
	maxResponseBytes         = 4 << 20
)

var (
	ErrCursorNotConnected = errors.New("not signed in to Cursor; run `grok-import login` first")
	ErrCursorUnauthorized = errors.New("Cursor session expired or unauthorized; run `grok-import login` again")
	ErrCursorPlanRequired = errors.New("this Cursor account lacks Grok Bot import access (requires Ultra or Premium team seat)")
	ErrNotShared          = errors.New("this Grok Bot does not publicly share its recipe")
	ErrBadLink            = errors.New("unrecognized Grok Bot link (expected x.ai/bot/<id>, grokbot://...?id=<id>, x.ai/bot/marketplace/bots/<slug>, or a 21-char share ID)")
	ErrCardMissing        = errors.New("could not find this Grok Bot card on x.ai")
	ErrBadAnswer          = errors.New("unrecognized response from Cursor / x.ai (upstream format may have changed)")

	shareIDRe    = regexp.MustCompile(`^[A-Za-z0-9_-]{21}$`)
	slugRe       = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,79}$`)
	hexColorRe   = regexp.MustCompile(`(?i)^#[0-9a-f]{3,8}$`)
	addHrefRe    = regexp.MustCompile(`"addHref"\s*:\s*"/bot/([A-Za-z0-9_-]{21})"`)
	botPathRe    = regexp.MustCompile(`/bot/([A-Za-z0-9_-]{21})`)
	ctrlCharRe   = regexp.MustCompile("[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
	cursorPlanRe = regexp.MustCompile(`(?i)requires an ultra|premium .*seat|ERROR_UNAUTHORIZED`)
	cursorUnauth = regexp.MustCompile(`ERROR_NOT_LOGGED_IN`)
	slugSanRe    = regexp.MustCompile(`[^a-z0-9]+`)
)

type Endpoints struct {
	APIBase           string
	LoginPage         string
	ClientID          string
	XAIBase           string
	AllowInsecureBlob bool
	HTTPClient        *http.Client
}

type Session struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token,omitempty"`
	UpdatedAtMs  int64  `json:"updated_at_ms"`
}

type Card struct {
	ShareID     string `json:"share_id"`
	Name        string `json:"name"`
	Creator     string `json:"creator,omitempty"`
	Description string `json:"description,omitempty"`
	Color       string `json:"color,omitempty"`
	URL         string `json:"url"`
	Slug        string `json:"slug,omitempty"`
}

type ExportSkill struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Body        string `json:"body"`
}

// BotSpecPackage matches vbot-hub/schema/botspec.schema.json (`vcoderbot.grok/1`).
type BotSpecPackage struct {
	Format         string            `json:"format"`
	Name           string            `json:"name"`
	Avatar         string            `json:"avatar,omitempty"`
	Role           string            `json:"role,omitempty"`
	Description    string            `json:"description"`
	Instructions   string            `json:"instructions"`
	GettingStarted string            `json:"getting_started,omitempty"`
	Skills         []ExportSkill     `json:"skills"`
	Routines       []json.RawMessage `json:"routines"`
	Plugins        []json.RawMessage `json:"plugins"`
	Memories       []string          `json:"memories"`
}

type Client struct {
	SessionPath string
	Endpoints   Endpoints
}

func defaultSessionPath() (string, error) {
	cfgDir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(cfgDir, "vbot-grok-import", "session.json"), nil
}

func (c *Client) resolvedEndpoints() Endpoints {
	ep := c.Endpoints
	if strings.TrimSpace(ep.APIBase) == "" {
		ep.APIBase = DefaultCursorAPIBase
	}
	ep.APIBase = strings.TrimRight(strings.TrimSpace(ep.APIBase), "/")
	if strings.TrimSpace(ep.LoginPage) == "" {
		ep.LoginPage = DefaultCursorLoginPage
	}
	if strings.TrimSpace(ep.ClientID) == "" {
		ep.ClientID = DefaultCursorCLIClientID
	}
	if strings.TrimSpace(ep.XAIBase) == "" {
		ep.XAIBase = DefaultXAIBase
	}
	ep.XAIBase = strings.TrimRight(strings.TrimSpace(ep.XAIBase), "/")
	if ep.HTTPClient == nil {
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.Proxy = http.ProxyFromEnvironment
		tr.TLSHandshakeTimeout = 15 * time.Second
		ep.HTTPClient = &http.Client{
			Timeout:   30 * time.Second,
			Transport: tr,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	return ep
}

func (c *Client) LoadSession() (Session, error) {
	raw, err := os.ReadFile(c.SessionPath)
	if errors.Is(err, os.ErrNotExist) {
		return Session{}, ErrCursorNotConnected
	}
	if err != nil {
		return Session{}, err
	}
	var s Session
	if err := json.Unmarshal(raw, &s); err != nil || strings.TrimSpace(s.AccessToken) == "" {
		return Session{}, ErrCursorNotConnected
	}
	return s, nil
}

func (c *Client) SaveSession(s Session) error {
	if err := os.MkdirAll(filepath.Dir(c.SessionPath), 0o700); err != nil {
		return err
	}
	s.UpdatedAtMs = time.Now().UnixMilli()
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(c.SessionPath, append(raw, '\n'), 0o600)
}

func (c *Client) ClearSession() error {
	err := os.Remove(c.SessionPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// ParseLink recognizes `https://x.ai/bot/<id>`, `grokbot://...?id=<id>`,
// `https://x.ai/bot/marketplace/bots/<slug>`, and bare 21-char share IDs.
func ParseLink(raw string) (shareID, slug string, err error) {
	trimmed := strings.TrimSpace(raw)
	if shareIDRe.MatchString(trimmed) {
		return trimmed, "", nil
	}
	u, perr := url.Parse(trimmed)
	if perr != nil {
		return "", "", ErrBadLink
	}
	switch strings.ToLower(u.Scheme) {
	case "grokbot":
		if id := u.Query().Get("id"); shareIDRe.MatchString(id) {
			return id, "", nil
		}
	case "https", "http":
		h := strings.ToLower(u.Hostname())
		if u.Scheme == "http" && h != "127.0.0.1" && h != "localhost" {
			break
		}
		if u.Scheme == "https" && h != "x.ai" && h != "www.x.ai" {
			break
		}
		parts := strings.Split(strings.Trim(u.Path, "/"), "/")
		if len(parts) == 4 && parts[0] == "bot" && parts[1] == "marketplace" && parts[2] == "bots" && slugRe.MatchString(parts[3]) {
			return "", parts[3], nil
		}
		if len(parts) == 2 && parts[0] == "bot" && shareIDRe.MatchString(parts[1]) {
			return parts[1], "", nil
		}
	}
	return "", "", ErrBadLink
}

func (c *Client) BeginPKCELogin() (loginURL, loginUUID, verifier string, err error) {
	ep := c.resolvedEndpoints()
	var rawVerifier [32]byte
	if _, err := rand.Read(rawVerifier[:]); err != nil {
		return "", "", "", err
	}
	verifier = base64.RawURLEncoding.EncodeToString(rawVerifier[:])
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])

	var id [16]byte
	_, _ = rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	loginUUID = fmt.Sprintf("%x-%x-%x-%x-%x", id[0:4], id[4:6], id[6:8], id[8:10], id[10:])

	q := url.Values{
		"challenge":      {challenge},
		"uuid":           {loginUUID},
		"mode":           {"login"},
		"redirectTarget": {"cli"},
	}
	return ep.LoginPage + "?" + q.Encode(), loginUUID, verifier, nil
}

func (c *Client) PollAuth(ctx context.Context, loginUUID, verifier string) (access, refresh string, waiting bool, err error) {
	ep := c.resolvedEndpoints()
	cliHdr := map[string]string{"x-cursor-client-type": "cli"}
	code, data, err := c.send(ctx, http.MethodPost, ep.APIBase+"/auth/poll", map[string]string{
		"uuid":     loginUUID,
		"verifier": verifier,
	}, "", cliHdr)
	if err != nil {
		return "", "", true, err
	}
	if code == http.StatusNotFound || code == http.StatusMethodNotAllowed {
		q := url.Values{"uuid": {loginUUID}, "verifier": {verifier}}
		code, data, err = c.send(ctx, http.MethodGet, ep.APIBase+"/auth/poll?"+q.Encode(), nil, "", cliHdr)
		if err != nil {
			return "", "", true, err
		}
	}
	if code == http.StatusNotFound {
		return "", "", true, nil
	}
	if code != http.StatusOK {
		return "", "", false, fmt.Errorf("Cursor rejected sign-in (HTTP %d)", code)
	}
	acc, ref := parseTokenPair(data)
	if acc == "" {
		return "", "", false, ErrBadAnswer
	}
	return acc, ref, false, nil
}

func (c *Client) FetchBotFromLink(ctx context.Context, rawLink string) (Card, BotSpecPackage, error) {
	shareID, slug, err := ParseLink(rawLink)
	if err != nil {
		return Card{}, BotSpecPackage{}, err
	}
	sess, err := c.LoadSession()
	if err != nil {
		return Card{}, BotSpecPackage{}, err
	}
	ep := c.resolvedEndpoints()
	var card Card
	if shareID != "" {
		card, err = c.fetchCardByID(ctx, ep, shareID)
	} else {
		card, err = c.fetchCardBySlug(ctx, ep, slug)
	}
	if err != nil {
		return card, BotSpecPackage{}, err
	}

	var recipe map[string]any
	err = c.withToken(ctx, sess, func(access string) error {
		var ferr error
		recipe, ferr = c.fetchRecipe(ctx, ep, access, card.ShareID)
		return ferr
	})
	if err != nil {
		return card, BotSpecPackage{}, err
	}
	pkg, err := ExportRecipe(recipe, card)
	return card, pkg, err
}

func (c *Client) withToken(ctx context.Context, sess Session, fn func(accessToken string) error) error {
	access, refresh := strings.TrimSpace(sess.AccessToken), strings.TrimSpace(sess.RefreshToken)
	renew := func() bool {
		newAcc, newRef, rerr := c.renewToken(ctx, refresh)
		if rerr != nil {
			return false
		}
		access, refresh = newAcc, newRef
		_ = c.SaveSession(Session{AccessToken: newAcc, RefreshToken: newRef})
		return true
	}
	if jwtExpired(access, time.Now()) && !renew() {
		_ = c.ClearSession()
		return ErrCursorUnauthorized
	}
	err := fn(access)
	if errors.Is(err, ErrCursorUnauthorized) {
		if renew() {
			err = fn(access)
		}
		if errors.Is(err, ErrCursorUnauthorized) {
			_ = c.ClearSession()
		}
	}
	return err
}

func (c *Client) renewToken(ctx context.Context, refresh string) (string, string, error) {
	if strings.TrimSpace(refresh) == "" {
		return "", "", ErrCursorUnauthorized
	}
	ep := c.resolvedEndpoints()
	code, data, err := c.send(ctx, http.MethodPost, ep.APIBase+"/oauth/token", map[string]string{
		"grant_type":    "refresh_token",
		"client_id":     ep.ClientID,
		"refresh_token": refresh,
	}, "", map[string]string{"x-cursor-client-type": "cli"})
	if err != nil || code != http.StatusOK {
		return "", "", ErrCursorUnauthorized
	}
	acc, ref := parseTokenPair(data)
	if acc == "" {
		return "", "", ErrCursorUnauthorized
	}
	if ref == "" {
		ref = refresh
	}
	return acc, ref, nil
}

func (c *Client) send(ctx context.Context, method, fullURL string, body any, bearer string, extra map[string]string) (int, []byte, error) {
	ep := c.resolvedEndpoints()
	var reader io.Reader
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		reader = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, fullURL, reader)
	if err != nil {
		return 0, nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range extra {
		req.Header.Set(k, v)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := ep.HTTPClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return resp.StatusCode, nil, err
	}
	if len(data) > maxResponseBytes {
		return resp.StatusCode, nil, errors.New("response exceeded 4MB limit")
	}
	return resp.StatusCode, data, nil
}

func jwtExpired(token string, now time.Time) bool {
	parts := strings.Split(token, ".")
	if len(parts) < 2 {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return false
	}
	var p struct {
		Exp float64 `json:"exp"`
	}
	if json.Unmarshal(raw, &p) != nil || p.Exp == 0 {
		return false
	}
	return int64(p.Exp) <= now.Unix()
}

func parseTokenPair(data []byte) (string, string) {
	var m map[string]any
	if json.Unmarshal(data, &m) != nil {
		return "", ""
	}
	pick := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
				return strings.TrimSpace(v)
			}
		}
		return ""
	}
	return pick("accessToken", "access_token"), pick("refreshToken", "refresh_token")
}

func xaiHostAllowed(u *url.URL, xaiBase string) bool {
	if u == nil {
		return false
	}
	if base, err := url.Parse(xaiBase); err == nil && base.Host != "" && strings.EqualFold(u.Host, base.Host) {
		return true
	}
	if u.Scheme != "https" {
		return false
	}
	h := strings.ToLower(u.Hostname())
	return h == "x.ai" || h == "www.x.ai"
}

func (c *Client) fetchXAIPage(ctx context.Context, ep Endpoints, pageURL string) (string, error) {
	u, err := url.Parse(pageURL)
	if err != nil || !xaiHostAllowed(u, ep.XAIBase) {
		return "", ErrBadLink
	}
	code, data, err := c.send(ctx, http.MethodGet, pageURL, nil, "", map[string]string{
		"Accept":     "text/html",
		"User-Agent": "vbot-grok-import/1.0",
	})
	if err != nil {
		return "", err
	}
	if code == http.StatusNotFound {
		return "", ErrCardMissing
	}
	if code != http.StatusOK {
		return "", fmt.Errorf("x.ai returned HTTP %d", code)
	}
	return string(data), nil
}

func (c *Client) fetchCardByID(ctx context.Context, ep Endpoints, shareID string) (Card, error) {
	html, err := c.fetchXAIPage(ctx, ep, ep.XAIBase+"/bot/"+shareID)
	if err != nil {
		return Card{}, err
	}
	for _, card := range CardsFromHTML(html, ep.XAIBase) {
		if card.ShareID == shareID {
			return card, nil
		}
	}
	return Card{}, ErrCardMissing
}

func (c *Client) fetchCardBySlug(ctx context.Context, ep Endpoints, slug string) (Card, error) {
	html, err := c.fetchXAIPage(ctx, ep, ep.XAIBase+"/bot/marketplace/bots/"+slug)
	if err != nil {
		return Card{}, err
	}
	cards := CardsFromHTML(html, ep.XAIBase)
	for _, card := range cards {
		if card.Slug == slug {
			return card, nil
		}
	}
	if len(cards) == 1 {
		return cards[0], nil
	}
	return Card{}, ErrCardMissing
}

func safeSignedBlobURL(v any, allowInsecure bool) string {
	raw, ok := v.(string)
	if !ok || strings.TrimSpace(raw) == "" {
		return ""
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.User != nil {
		return ""
	}
	if allowInsecure && (u.Scheme == "http" || u.Scheme == "https") {
		return u.String()
	}
	if u.Scheme != "https" {
		return ""
	}
	h := u.Hostname()
	if h == "" || strings.EqualFold(h, "localhost") || net.ParseIP(h) != nil {
		return ""
	}
	return u.String()
}

func (c *Client) fetchRecipe(ctx context.Context, ep Endpoints, access, shareID string) (map[string]any, error) {
	code, data, err := c.send(
		ctx,
		http.MethodPost,
		ep.APIBase+cursorImportDetailsPath,
		map[string]string{"shareId": shareID},
		access,
		map[string]string{"connect-protocol-version": "1"},
	)
	if err != nil {
		return nil, err
	}
	var details map[string]any
	_ = json.Unmarshal(data, &details)
	text := string(data)
	dcode, _ := details["code"].(string)
	switch {
	case cursorPlanRe.MatchString(text):
		return nil, ErrCursorPlanRequired
	case code == http.StatusUnauthorized || dcode == "unauthenticated" || cursorUnauth.MatchString(text):
		return nil, ErrCursorUnauthorized
	case code == http.StatusNotFound:
		return nil, ErrNotShared
	case code != http.StatusOK:
		return nil, fmt.Errorf("Cursor template fetch failed (HTTP %d)", code)
	case details == nil:
		return nil, ErrBadAnswer
	}
	if r, ok := details["recipe"].(map[string]any); ok {
		return r, nil
	}
	tmpl, _ := details["template"].(map[string]any)
	var blobURL string
	for _, v := range []any{details["blobGetUrl"], details["blob_get_url"], tmpl["blobGetUrl"]} {
		if blobURL = safeSignedBlobURL(v, ep.AllowInsecureBlob); blobURL != "" {
			break
		}
	}
	if blobURL == "" {
		return nil, ErrBadAnswer
	}
	// Signed blob URL is fetched WITHOUT sending the Cursor Authorization header.
	bCode, bData, err := c.send(ctx, http.MethodGet, blobURL, nil, "", nil)
	if err != nil {
		return nil, err
	}
	if bCode != http.StatusOK {
		return nil, fmt.Errorf("template blob download failed (HTTP %d)", bCode)
	}
	var recipe map[string]any
	if json.Unmarshal(bData, &recipe) != nil {
		return nil, ErrBadAnswer
	}
	return recipe, nil
}

// --- Next.js Flight HTML Card Extraction & Recipe Conversion ---

const nextFlightMarker = `self.__next_f.push([1,`

func extractNextFlightText(html string) string {
	var sb strings.Builder
	at := strings.Index(html, nextFlightMarker)
	for at >= 0 {
		start := at + len(nextFlightMarker)
		if start < len(html) && html[start] == '"' {
			end := start + 1
			for end < len(html) && html[end] != '"' {
				if html[end] == '\\' {
					end += 2
				} else {
					end++
				}
			}
			if end < len(html) {
				var chunk string
				if json.Unmarshal([]byte(html[start:end+1]), &chunk) == nil {
					sb.WriteString(chunk)
				}
			}
		}
		next := strings.Index(html[at+len(nextFlightMarker):], nextFlightMarker)
		if next < 0 {
			break
		}
		at = at + len(nextFlightMarker) + next
	}
	return sb.String()
}

func findMatchingBrace(text string, start int) int {
	depth, quoted, escaped := 0, false, false
	for i := start; i < len(text); i++ {
		c := text[i]
		if quoted {
			switch {
			case escaped:
				escaped = false
			case c == '\\':
				escaped = true
			case c == '"':
				quoted = false
			}
			continue
		}
		switch c {
		case '"':
			quoted = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func jsonObjectAt(text string, start int) map[string]any {
	if start < 0 || start >= len(text) || text[start] != '{' {
		return nil
	}
	end := findMatchingBrace(text, start)
	if end < 0 {
		return nil
	}
	var m map[string]any
	if json.Unmarshal([]byte(text[start:end+1]), &m) != nil {
		return nil
	}
	return m
}

func walkJSONObjects(text string, yield func(map[string]any)) {
	at := 0
	for {
		i := strings.IndexByte(text[at:], '{')
		if i < 0 {
			return
		}
		start := at + i
		end := findMatchingBrace(text, start)
		if end < 0 {
			return
		}
		var m map[string]any
		if json.Unmarshal([]byte(text[start:end+1]), &m) != nil {
			walkJSONObjects(text[start+1:end], yield)
		} else {
			yield(m)
		}
		at = end + 1
	}
}

func cleanStr(v any, limit int) string {
	var s string
	switch t := v.(type) {
	case string:
		s = t
	case float64:
		s = fmt.Sprint(t)
	default:
		return ""
	}
	s = strings.TrimSpace(ctrlCharRe.ReplaceAllString(s, ""))
	if utf8.RuneCountInString(s) > limit {
		s = string([]rune(s)[:limit])
	}
	return s
}

func oneLine(v any, limit int) string {
	s := strings.Join(strings.Fields(cleanStr(v, 100000)), " ")
	if utf8.RuneCountInString(s) > limit {
		s = string([]rune(s)[:limit])
	}
	return s
}

func firstStr(vals ...any) string {
	for _, v := range vals {
		if s := cleanStr(v, 100000); s != "" {
			return s
		}
	}
	return ""
}

func getField(m map[string]any, keys ...string) any {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil && v != "" {
			return v
		}
	}
	return nil
}

func cardFromEntry(e map[string]any, xaiBase string) *Card {
	href := cleanStr(getField(e, "addHref", "add_href", "href", "installUrl", "url"), 300)
	id := ""
	if m := botPathRe.FindStringSubmatch(href); m != nil {
		id = m[1]
	} else {
		for _, f := range []string{"shareId", "templateId", "botTemplateId", "publicShareId", "id"} {
			if c := cleanStr(e[f], 40); shareIDRe.MatchString(c) {
				id = c
				break
			}
		}
	}
	if id == "" {
		return nil
	}
	name := oneLine(getField(e, "botName", "name"), 100)
	if name == "" {
		return nil
	}
	c := &Card{
		ShareID:     id,
		Name:        name,
		Creator:     oneLine(getField(e, "sharerName", "creator", "author"), 100),
		Description: cleanStr(getField(e, "description", "summary", "tagline"), 2000),
		URL:         strings.TrimRight(xaiBase, "/") + "/bot/" + id,
	}
	if col := cleanStr(getField(e, "color", "avatarColor"), 40); hexColorRe.MatchString(col) {
		c.Color = col
	}
	if slug := cleanStr(getField(e, "slug", "marketplaceSlug", "id"), 80); slugRe.MatchString(slug) && slug != id {
		c.Slug = slug
	}
	return c
}

func cardsFromTree(e map[string]any, xaiBase string, found map[string]*Card, order *[]string) {
	if c := cardFromEntry(e, xaiBase); c != nil {
		if _, ok := found[c.ShareID]; !ok {
			found[c.ShareID] = c
			*order = append(*order, c.ShareID)
		}
	}
	for _, v := range e {
		switch t := v.(type) {
		case map[string]any:
			cardsFromTree(t, xaiBase, found, order)
		case []any:
			for _, it := range t {
				if m, ok := it.(map[string]any); ok {
					cardsFromTree(m, xaiBase, found, order)
				}
			}
		}
	}
}

func CardsFromHTML(html, xaiBase string) []Card {
	if xaiBase == "" {
		xaiBase = DefaultXAIBase
	}
	text := strings.ReplaceAll(extractNextFlightText(html), `\"`, `"`)
	if text == "" {
		text = strings.ReplaceAll(html, `\"`, `"`)
	}
	found := map[string]*Card{}
	var order []string
	walkJSONObjects(text, func(m map[string]any) { cardsFromTree(m, xaiBase, found, &order) })
	for _, m := range addHrefRe.FindAllStringSubmatchIndex(text, -1) {
		id := text[m[2]:m[3]]
		if _, ok := found[id]; ok {
			continue
		}
		entry := jsonObjectAt(text, strings.LastIndex(text[:m[0]], "{"))
		if entry == nil {
			entry = map[string]any{}
		}
		entry["shareId"] = id
		if c := cardFromEntry(entry, xaiBase); c != nil {
			found[c.ShareID] = c
			order = append(order, c.ShareID)
		}
	}
	out := make([]Card, 0, len(order))
	for _, id := range order {
		out = append(out, *found[id])
	}
	return out
}

func slugifySkillName(raw string) string {
	s := strings.Trim(slugSanRe.ReplaceAllString(strings.ToLower(strings.TrimSpace(raw)), "-"), "-")
	if len(s) > 64 {
		s = strings.Trim(s[:64], "-")
	}
	return s
}

func ExportRecipe(recipe map[string]any, card Card) (BotSpecPackage, error) {
	asMap := func(v any) map[string]any {
		if m, ok := v.(map[string]any); ok && m != nil {
			return m
		}
		return map[string]any{}
	}
	asList := func(v any) []any {
		l, _ := v.([]any)
		return l
	}
	firstNonNil := func(vs ...any) any {
		for _, v := range vs {
			if v != nil {
				return v
			}
		}
		return nil
	}

	persona := asMap(firstNonNil(recipe["persona"], recipe["profile"]))
	jobParts, factParts := extractRecipeMemories(recipe, asMap, asList)
	skills, gettingStartedSlug := extractRecipeSkills(recipe, asMap, asList)

	instructions := firstStr(recipe["instructions"], persona["instructions"], persona["systemPrompt"])
	if instructions == "" && len(jobParts) > 0 {
		instructions = strings.Join(jobParts, "\n\n")
	}
	if instructions == "" {
		instructions, _ = persona["description"].(string)
		instructions = strings.TrimSpace(instructions)
	}
	name := firstStr(persona["name"], recipe["botName"], recipe["name"], card.Name)
	if name == "" {
		name = "Grok Bot"
	}
	rawList := func(v any) []json.RawMessage {
		out := []json.RawMessage{}
		for _, it := range asList(v) {
			if b, err := json.Marshal(it); err == nil {
				out = append(out, b)
			}
		}
		return out
	}
	pkg := BotSpecPackage{
		Format:         "vcoderbot.grok/1",
		Name:           name,
		Description:    firstStr(card.Description, persona["description"], recipe["description"]),
		Instructions:   instructions,
		GettingStarted: gettingStartedSlug,
		Skills:         skills,
		Routines:       rawList(recipe["routines"]),
		Plugins:        rawList(firstNonNil(recipe["plugins"], recipe["integrations"])),
		Memories:       factParts,
	}
	if pkg.Instructions == "" && len(pkg.Skills) == 0 {
		return pkg, ErrBadAnswer
	}
	return pkg, nil
}

func extractRecipeMemories(recipe map[string]any, asMap func(any) map[string]any, asList func(any) []any) (jobParts, factParts []string) {
	factParts = []string{}
	rawMem := getField(recipe, "memories", "memory")
	var entries []any
	if s, ok := rawMem.(string); ok {
		entries = []any{s}
	} else {
		entries = asList(rawMem)
	}
	for _, e := range entries {
		if s, ok := e.(string); ok {
			if cleanStr(s, 100000) != "" {
				factParts = append(factParts, strings.TrimSpace(s))
			}
			continue
		}
		m := asMap(e)
		txt := firstStr(m["content"], m["text"], m["profile"], m["md"])
		if txt == "" {
			continue
		}
		if cleanStr(m["kind"], 40) == "profile" {
			jobParts = append(jobParts, txt)
		} else {
			factParts = append(factParts, txt)
		}
	}
	return jobParts, factParts
}

func extractRecipeSkills(recipe map[string]any, asMap func(any) map[string]any, asList func(any) []any) ([]ExportSkill, string) {
	skills := []ExportSkill{}
	gettingStartedSlug := ""
	switch st := recipe["gettingStarted"].(type) {
	case string:
		if strings.TrimSpace(st) != "" {
			skills = append(skills, ExportSkill{
				Name:        "getting-started",
				Description: "Getting started with this bot.",
				Body:        st,
			})
			gettingStartedSlug = "getting-started"
		}
	case map[string]any:
		if body := firstStr(st["content"], st["body"], st["text"]); body != "" {
			n := slugifySkillName(firstStr(st["name"]))
			if n == "" {
				n = "getting-started"
			}
			d := firstStr(st["description"])
			if d == "" {
				d = "Getting started with this bot."
			}
			skills = append(skills, ExportSkill{Name: n, Description: d, Body: body})
			if n == "getting-started" {
				gettingStartedSlug = n
			}
		}
	}
	for _, item := range asList(recipe["skills"]) {
		var sk ExportSkill
		if s, ok := item.(string); ok {
			sk = ExportSkill{Name: slugifySkillName(s)}
		} else {
			m := asMap(item)
			sk = ExportSkill{
				Name:        slugifySkillName(firstStr(m["name"], m["title"], m["slug"])),
				Description: firstStr(m["description"], m["summary"]),
				Body:        firstStr(m["body"], m["instructions"], m["content"], m["text"]),
			}
		}
		if sk.Name == "" {
			continue
		}
		if sk.Description == "" {
			sk.Description = sk.Name
		}
		if sk.Name == "getting-started" {
			gettingStartedSlug = "getting-started"
		}
		skills = append(skills, sk)
	}
	return skills, gettingStartedSlug
}
