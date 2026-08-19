package main

import (
	"context"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"
)

/*
A SOCKS5 proxy on loopback, which is how the app reaches the tunnel.

SOCKS rather than a plain forwarded port, because the app must go on addressing the server by its own
name: the URL, the `Host` header, the SNI and the certificate check all have to keep saying
`note.example.org` or the connection is either wrong or insecure. A proxy takes the name
and connects; a forwarded port would take a rewritten URL and hope.

Two locks on the door, and they are for two different people:

  - **A password**, generated fresh for every launch and known only to the app that started this
    process. Loopback is not private: every program the user runs can connect to it, and without this
    the university's network would be one `curl --socks5` away for all of them.
  - **A list of destinations**, given in the configuration. This one is about the app itself. The
    thing on the other end of the proxy is a browser engine running plugin code, and the answer to
    "what could a plugin reach if it got hold of the credential" should be "the server, and nothing
    else on the campus network".
*/

const (
	socksVersion   = 0x05
	authVersion    = 0x01
	methodUserPass = 0x02
	methodNone     = 0xff
	commandConnect = 0x01
	addressIPv4    = 0x01
	addressDomain  = 0x03
	addressIPv6    = 0x04
)

// SOCKS replies, of which we send a useful subset.
const (
	replySucceeded       = 0x00
	replyGeneralFailure  = 0x01
	replyNotAllowed      = 0x02
	replyHostUnreachable = 0x04
	replyCommandRefused  = 0x07
)

type proxy struct {
	network *network
	log     *logger

	username string
	password string
	// Lower-cased "host:port", exactly as the app is expected to ask for them.
	allowed map[string]bool
}

func newProxy(n *network, cfg config, log *logger) (*proxy, error) {
	if cfg.Socks.Password == "" {
		return nil, errors.New("no proxy credential was given, and an open proxy onto the university network is not something to ship")
	}
	if len(cfg.Allow) == 0 {
		return nil, errors.New("no destination was allowed, so there would be nothing to connect to")
	}
	allowed := make(map[string]bool, len(cfg.Allow))
	for _, destination := range cfg.Allow {
		allowed[strings.ToLower(strings.TrimSpace(destination))] = true
	}
	return &proxy{network: n, log: log, username: cfg.Socks.Username, password: cfg.Socks.Password, allowed: allowed}, nil
}

func (p *proxy) serve(listener net.Listener) {
	for {
		client, err := listener.Accept()
		if err != nil {
			return
		}
		go func() {
			defer client.Close()
			if err := p.handle(client); err != nil {
				p.log.printf("proxy: %v", err)
			}
		}()
	}
}

func (p *proxy) handle(client net.Conn) error {
	// The handshake is short and entirely local; a client that stalls in the middle of it is not one
	// of ours.
	_ = client.SetDeadline(time.Now().Add(30 * time.Second))

	if err := p.greet(client); err != nil {
		return err
	}
	if err := p.authenticate(client); err != nil {
		return err
	}
	host, port, err := p.request(client)
	if err != nil {
		return err
	}

	destination := strings.ToLower(net.JoinHostPort(host, strconv.Itoa(int(port))))
	if !p.allowed[destination] {
		_ = reply(client, replyNotAllowed)
		return fmt.Errorf("refused a connection to %s, which is not the server", destination)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	address, err := p.network.resolve(ctx, host)
	if err != nil {
		_ = reply(client, replyHostUnreachable)
		return err
	}
	server, err := p.network.dial(ctx, address, port)
	if err != nil {
		_ = reply(client, replyHostUnreachable)
		return fmt.Errorf("cannot reach %s through the tunnel: %w", destination, err)
	}
	defer server.Close()

	if err := reply(client, replySucceeded); err != nil {
		return err
	}
	// From here it is somebody else's conversation, and it can last as long as it likes.
	_ = client.SetDeadline(time.Time{})
	p.log.printf("proxy: %s -> %s", destination, address)

	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(server, client); done <- struct{}{} }()
	go func() { _, _ = io.Copy(client, server); done <- struct{}{} }()
	<-done
	return nil
}

func (p *proxy) greet(client net.Conn) error {
	header := make([]byte, 2)
	if _, err := io.ReadFull(client, header); err != nil {
		return err
	}
	if header[0] != socksVersion {
		return fmt.Errorf("not SOCKS5 (version %d)", header[0])
	}
	methods := make([]byte, header[1])
	if _, err := io.ReadFull(client, methods); err != nil {
		return err
	}
	for _, method := range methods {
		if method == methodUserPass {
			_, err := client.Write([]byte{socksVersion, methodUserPass})
			return err
		}
	}
	// Saying "none of your methods" and hanging up is the honest answer; the alternative is an
	// unauthenticated proxy.
	_, _ = client.Write([]byte{socksVersion, methodNone})
	return errors.New("a client offered no password")
}

func (p *proxy) authenticate(client net.Conn) error {
	header := make([]byte, 2)
	if _, err := io.ReadFull(client, header); err != nil {
		return err
	}
	if header[0] != authVersion {
		return fmt.Errorf("unknown authentication version %d", header[0])
	}
	username := make([]byte, header[1])
	if _, err := io.ReadFull(client, username); err != nil {
		return err
	}
	size := make([]byte, 1)
	if _, err := io.ReadFull(client, size); err != nil {
		return err
	}
	password := make([]byte, size[0])
	if _, err := io.ReadFull(client, password); err != nil {
		return err
	}

	// Constant time, because the alternative is a local oracle for a credential that opens a way into
	// the university network.
	userOK := subtle.ConstantTimeCompare(username, []byte(p.username)) == 1
	passOK := subtle.ConstantTimeCompare(password, []byte(p.password)) == 1
	if !userOK || !passOK {
		_, _ = client.Write([]byte{authVersion, 0x01})
		return errors.New("a client offered the wrong password")
	}
	_, err := client.Write([]byte{authVersion, 0x00})
	return err
}

// request reads the CONNECT and gives back what it asks for, without resolving anything: a name is
// carried through to the far side of the tunnel, where it is the only place it may mean anything.
func (p *proxy) request(client net.Conn) (string, uint16, error) {
	header := make([]byte, 4)
	if _, err := io.ReadFull(client, header); err != nil {
		return "", 0, err
	}
	if header[0] != socksVersion {
		return "", 0, fmt.Errorf("not SOCKS5 (version %d)", header[0])
	}
	if header[1] != commandConnect {
		_ = reply(client, replyCommandRefused)
		return "", 0, fmt.Errorf("only CONNECT is offered, not command %d", header[1])
	}

	var host string
	switch header[3] {
	case addressIPv4:
		raw := make([]byte, 4)
		if _, err := io.ReadFull(client, raw); err != nil {
			return "", 0, err
		}
		host = netip.AddrFrom4([4]byte(raw)).String()
	case addressIPv6:
		raw := make([]byte, 16)
		if _, err := io.ReadFull(client, raw); err != nil {
			return "", 0, err
		}
		host = netip.AddrFrom16([16]byte(raw)).String()
	case addressDomain:
		size := make([]byte, 1)
		if _, err := io.ReadFull(client, size); err != nil {
			return "", 0, err
		}
		raw := make([]byte, size[0])
		if _, err := io.ReadFull(client, raw); err != nil {
			return "", 0, err
		}
		host = string(raw)
	default:
		_ = reply(client, replyGeneralFailure)
		return "", 0, fmt.Errorf("unknown address type %d", header[3])
	}

	raw := make([]byte, 2)
	if _, err := io.ReadFull(client, raw); err != nil {
		return "", 0, err
	}
	return host, binary.BigEndian.Uint16(raw), nil
}

// reply answers the CONNECT. The bound address is reported as 0.0.0.0:0 — it is the address the proxy
// used on the far side, and no client has ever needed to know it.
func reply(client net.Conn, code byte) error {
	_, err := client.Write([]byte{socksVersion, code, 0x00, addressIPv4, 0, 0, 0, 0, 0, 0})
	return err
}
