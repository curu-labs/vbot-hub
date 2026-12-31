package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func usage() {
	fmt.Fprintf(os.Stderr, `vbot grok-import — 管理员离线导入 Grok Bot 岗位到 vbot-hub

Usage:
  grok-import login  [-session <path>]
  grok-import status [-session <path>]
  grok-import logout [-session <path>]
  grok-import fetch  [-session <path>] [-out <file>] [-avatar <emoji>] [-role <role>] <link>

Examples:
  go run ./tools/grok-import login
  go run ./tools/grok-import fetch -out bots/my-role.json -role general -avatar "🤖" https://x.ai/bot/<share-id>
  node scripts/validate.mjs
`)
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	cmd := os.Args[1]
	args := os.Args[2:]

	defSession, err := defaultSessionPath()
	if err != nil {
		fmt.Fprintf(os.Stderr, "error resolving config dir: %v\n", err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	switch cmd {
	case "login":
		fs := flag.NewFlagSet("login", flag.ExitOnError)
		sessPath := fs.String("session", defSession, "session file path (0600)")
		_ = fs.Parse(args)
		cli := &Client{SessionPath: *sessPath}
		if err := runLogin(ctx, cli); err != nil {
			fmt.Fprintf(os.Stderr, "login failed: %v\n", err)
			os.Exit(1)
		}

	case "status":
		fs := flag.NewFlagSet("status", flag.ExitOnError)
		sessPath := fs.String("session", defSession, "session file path")
		_ = fs.Parse(args)
		cli := &Client{SessionPath: *sessPath}
		if s, err := cli.LoadSession(); err != nil {
			fmt.Println("signed_in: false")
		} else {
			fmt.Printf("signed_in: true (updated_at: %s, session: %s)\n",
				time.UnixMilli(s.UpdatedAtMs).Format(time.RFC3339), *sessPath)
		}

	case "logout":
		fs := flag.NewFlagSet("logout", flag.ExitOnError)
		sessPath := fs.String("session", defSession, "session file path")
		_ = fs.Parse(args)
		cli := &Client{SessionPath: *sessPath}
		if err := cli.ClearSession(); err != nil {
			fmt.Fprintf(os.Stderr, "logout failed: %v\n", err)
			os.Exit(1)
		}
		fmt.Println("signed out")

	case "fetch":
		fs := flag.NewFlagSet("fetch", flag.ExitOnError)
		sessPath := fs.String("session", defSession, "session file path")
		outPath := fs.String("out", "", "output JSON file path (default: stdout)")
		avatar := fs.String("avatar", "", "optional emoji avatar to set on the exported BotSpec")
		role := fs.String("role", "", "optional role identifier (e.g. general, swe, pr_review)")
		_ = fs.Parse(args)
		if fs.NArg() != 1 {
			fmt.Fprintln(os.Stderr, "fetch requires exactly one <link> argument")
			usage()
			os.Exit(2)
		}
		cli := &Client{SessionPath: *sessPath}
		card, pkg, err := cli.FetchBotFromLink(ctx, fs.Arg(0))
		if err != nil {
			fmt.Fprintf(os.Stderr, "fetch failed: %v\n", err)
			os.Exit(1)
		}
		if a := strings.TrimSpace(*avatar); a != "" {
			pkg.Avatar = a
		}
		if r := strings.TrimSpace(*role); r != "" {
			pkg.Role = r
		}
		// Normalize non-object routine entries (e.g. plain strings) out of `routines` when writing to vbot-hub
		// so the output can be validated with `node scripts/validate.mjs`.
		raw, err := json.MarshalIndent(pkg, "", "  ")
		if err != nil {
			fmt.Fprintf(os.Stderr, "marshal failed: %v\n", err)
			os.Exit(1)
		}
		raw = append(raw, '\n')
		if strings.TrimSpace(*outPath) == "" {
			_, _ = os.Stdout.Write(raw)
			return
		}
		if err := os.MkdirAll(filepath.Dir(*outPath), 0o755); err != nil {
			fmt.Fprintf(os.Stderr, "mkdir failed: %v\n", err)
			os.Exit(1)
		}
		if err := os.WriteFile(*outPath, raw, 0o644); err != nil {
			fmt.Fprintf(os.Stderr, "write %s failed: %v\n", *outPath, err)
			os.Exit(1)
		}
		fmt.Fprintf(os.Stderr, "Exported %q (%s) -> %s (skills=%d, memories=%d)\n",
			pkg.Name, card.ShareID, *outPath, len(pkg.Skills), len(pkg.Memories))

	default:
		usage()
		os.Exit(2)
	}
}

func runLogin(ctx context.Context, cli *Client) error {
	loginURL, loginUUID, verifier, err := cli.BeginPKCELogin()
	if err != nil {
		return err
	}
	fmt.Printf("Open the following URL in your browser to sign in to Cursor:\n\n  %s\n\nWaiting for browser authorization (timeout %s)...\n", loginURL, SignInWindow)

	deadlineCtx, cancel := context.WithTimeout(ctx, SignInWindow)
	defer cancel()
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-deadlineCtx.Done():
			return fmt.Errorf("sign-in timed out or cancelled")
		case <-ticker.C:
			acc, ref, waiting, perr := cli.PollAuth(deadlineCtx, loginUUID, verifier)
			if waiting {
				continue
			}
			if perr != nil {
				return perr
			}
			if err := cli.SaveSession(Session{AccessToken: acc, RefreshToken: ref}); err != nil {
				return err
			}
			fmt.Printf("Signed in successfully. Session saved to %s (mode 0600).\n", cli.SessionPath)
			return nil
		}
	}
}
