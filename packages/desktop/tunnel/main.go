// Command note-tunnel connects the desktop app to a server that only exists inside a university
// network, and does it for the app alone. See README.md and ADR 0048.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

type config struct {
	// Host, or host:port; 443 when no port is given.
	Gateway  string `json:"gateway"`
	Group    string `json:"group"`
	Username string `json:"username"`
	Password string `json:"password"`
	Socks    struct {
		Username string `json:"username"`
		Password string `json:"password"`
	} `json:"socks"`
	// The destinations the proxy may dial, as "host:port". Required.
	Allow []string `json:"allow"`
	// A certificate authority in PEM, for tests against a gateway of our own. Empty in every real
	// configuration, and then the system's roots apply.
	CA string `json:"ca"`
}

var osHostname = os.Hostname

func main() {
	log := &logger{out: os.Stderr}
	useResolvers(os.Getenv("NOTE_TUNNEL_DNS"))

	// Configuration comes in on stdin rather than in arguments, because on Windows and on Linux any
	// process the user is running can read another's command line, and one of these fields is the
	// user's university password.
	input := bufio.NewReader(os.Stdin)
	line, err := input.ReadString('\n')
	if err != nil && strings.TrimSpace(line) == "" {
		fail(log, fmt.Errorf("no configuration arrived: %w", err))
	}
	var cfg config
	if err := json.Unmarshal([]byte(line), &cfg); err != nil {
		fail(log, fmt.Errorf("the configuration could not be read: %w", err))
	}
	if cfg.Gateway == "" || cfg.Username == "" || cfg.Password == "" {
		fail(log, fmt.Errorf("the configuration needs a gateway, a username and a password"))
	}

	// Bound before anything is dialled, so the app has a port to configure itself with while the
	// gateway is still being talked to. Connections that arrive before the tunnel is up wait in the
	// accept queue, which is exactly the right behaviour: they are about to work.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fail(log, fmt.Errorf("cannot open a local port: %w", err))
	}
	defer listener.Close()
	emit(event{Event: "listening", Port: listener.Addr().(*net.TCPAddr).Port})

	tunnel, err := dialGateway(cfg, log)
	if err != nil {
		fail(log, err)
	}
	link, err := newNetwork(tunnel, log)
	if err != nil {
		tunnel.close()
		fail(log, err)
	}
	proxy, err := newProxy(link, cfg, log)
	if err != nil {
		link.close()
		fail(log, err)
	}
	go proxy.serve(listener)

	dns := make([]string, 0, len(tunnel.cfg.DNS))
	for _, resolver := range tunnel.cfg.DNS {
		dns = append(dns, resolver.String())
	}
	emit(event{Event: "up", Address: tunnel.cfg.Address.String(), MTU: tunnel.cfg.MTU, DNS: dns})

	// Three ways this ends, and all of them are ordinary.
	ended := make(chan error, 3)
	go func() { ended <- link.wait() }()
	go func() {
		// The app holds the other end of this pipe. If it exits, crashes or is killed, the read
		// returns and the tunnel goes with it — which is the only thing standing between a crash and
		// a VPN session nobody knows is open.
		_, _ = io.Copy(io.Discard, input)
		ended <- nil
	}()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	go func() { <-signals; ended <- nil }()

	err = <-ended
	reason := ""
	if err != nil {
		reason = err.Error()
	}
	emit(event{Event: "down", Reason: reason})
	link.close()
	_ = listener.Close()
	if err != nil {
		os.Exit(1)
	}
}

// --- talking to the app ---------------------------------------------------------------------------

type event struct {
	Event   string   `json:"event"`
	Port    int      `json:"port,omitempty"`
	Address string   `json:"address,omitempty"`
	MTU     int      `json:"mtu,omitempty"`
	DNS     []string `json:"dns,omitempty"`
	Reason  string   `json:"reason,omitempty"`
	// Set when trying again would only be refused again: a wrong password, a group that does not
	// exist, a gateway asking for a second factor there is nowhere to type.
	Fatal bool `json:"fatal,omitempty"`
}

var emitting sync.Mutex

// One JSON object per line on stdout, and nothing else on stdout ever: the app parses this.
func emit(e event) {
	emitting.Lock()
	defer emitting.Unlock()
	encoded, err := json.Marshal(e)
	if err != nil {
		return
	}
	_, _ = os.Stdout.Write(append(encoded, '\n'))
}

func fail(log *logger, err error) {
	log.printf("%v", err)
	var refused *refusal
	emit(event{Event: "failed", Reason: err.Error(), Fatal: errors.As(err, &refused)})
	os.Exit(1)
}

type logger struct {
	mu  sync.Mutex
	out io.Writer
}

// Diagnostics go to stderr, where the app collects them into its own log. Nothing here prints a
// password, and nothing here should ever be made to.
func (l *logger) printf(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	fmt.Fprintf(l.out, "%s tunnel: %s\n", time.Now().Format(time.RFC3339), fmt.Sprintf(format, args...))
}
