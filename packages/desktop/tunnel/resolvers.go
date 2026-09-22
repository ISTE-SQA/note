package main

import (
	"context"
	"net"
	"strings"
	"time"
)

// useResolvers points name resolution at the servers the app names, when it names any.
//
// The helper is a static Go binary, which resolves names itself from /etc/resolv.conf. The Android app
// runs the Linux build (ADR 0211), and Android has no /etc/resolv.conf: its resolver is a daemon the C
// library talks to, which a static binary cannot reach. So Go falls back to 127.0.0.1:53, nothing is
// listening there, and the gateway's name never resolves. The app reads the phone's DNS servers from
// the connection it is on and passes them in NOTE_TUNNEL_DNS, comma-separated; each is tried in turn.
// Empty — every desktop platform — changes nothing.
func useResolvers(list string) {
	var servers []string
	for _, server := range strings.Split(list, ",") {
		server = strings.TrimSpace(server)
		if server == "" {
			continue
		}
		if _, _, err := net.SplitHostPort(server); err != nil {
			server = net.JoinHostPort(server, "53")
		}
		servers = append(servers, server)
	}
	if len(servers) == 0 {
		return
	}
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			dialer := net.Dialer{Timeout: 5 * time.Second}
			var last error
			for _, server := range servers {
				conn, err := dialer.DialContext(ctx, network, server)
				if err == nil {
					return conn, nil
				}
				last = err
			}
			return nil, last
		},
	}
}
