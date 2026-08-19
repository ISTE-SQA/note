package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os/exec"
	"strings"
	"testing"
	"time"
)

/*
The contract between this program and the app that runs it.

Everything else in this package is tested by calling into it. This one runs the actual binary the
installer ships, feeds it the JSON `src/vpn/tunnel.ts` writes, and reads the JSON that file parses —
because the two halves are in different languages and nothing else would notice if one of them
changed its mind about a field name.
*/

func TestTheBinarySpeaksToTheApp(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the binary")
	}
	gateway := startGateway(t, "hello from inside")

	command := exec.Command("go", "run", ".")
	stdin, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	command.Stderr = io.Discard
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = stdin.Close()
		_ = command.Wait()
	})

	// Exactly the shape `Tunnel.connect` writes, on one line, with the password never in an argument.
	configuration := map[string]any{
		"gateway":  gateway.address,
		"group":    "USTUTT",
		"username": "ac000000@uni-stuttgart.de",
		"password": "correct horse",
		"socks":    map[string]string{"username": "note", "password": "opensesame"},
		"allow":    []string{"note.internal:8080"},
		"ca":       gateway.ca,
	}
	encoded, err := json.Marshal(configuration)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintf(stdin, "%s\n", encoded); err != nil {
		t.Fatal(err)
	}

	reports := bufio.NewScanner(stdout)
	port := 0
	up := false
	deadline := time.AfterFunc(60*time.Second, func() { _ = command.Process.Kill() })
	defer deadline.Stop()
	for reports.Scan() {
		var report struct {
			Event   string `json:"event"`
			Port    int    `json:"port"`
			Address string `json:"address"`
			Reason  string `json:"reason"`
		}
		if err := json.Unmarshal(reports.Bytes(), &report); err != nil {
			t.Fatalf("the app would not be able to read %q: %v", reports.Text(), err)
		}
		switch report.Event {
		case "listening":
			port = report.Port
		case "up":
			if report.Address == "" {
				t.Fatal("came up without saying what address it was given")
			}
			up = true
		case "failed", "down":
			t.Fatalf("the tunnel did not come up: %s", report.Reason)
		}
		if up {
			break
		}
	}
	if !up || port == 0 {
		t.Fatal("the binary never reported a listening port and a working tunnel")
	}

	cfg := config{Allow: []string{"note.internal:8080"}}
	cfg.Socks.Username = "note"
	cfg.Socks.Password = "opensesame"
	if body := get(t, port, cfg, "note.internal:8080"); !strings.Contains(body, "hello from inside") {
		t.Fatalf("the binary carried %q", body)
	}

	// Closing stdin is how the app says it is gone — including when it has crashed and is not saying
	// anything at all — and the tunnel has to go with it.
	_ = stdin.Close()
	done := make(chan error, 1)
	go func() { done <- command.Wait() }()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("the tunnel outlived the app that started it")
	}
	if _, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), time.Second); err == nil {
		t.Fatal("the proxy is still listening after the app went away")
	}
}
