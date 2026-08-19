package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/link/channel"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
)

/*
The whole path, with a gateway of our own.

The fake gateway is not a mock: it answers the real authentication exchange, speaks the real frame
format, and puts the packets it receives into a second network stack that really does run TCP. So a
test that says "the proxy fetched this over the tunnel" means an actual TCP connection was carried,
in frames, over TLS, and answered — which is the only way to find out whether the framing, the
address assignment and the two pumps agree with each other.
*/

const (
	clientAddress = "10.99.0.2"
	serverAddress = "10.99.0.9"
)

func TestTunnelCarriesAConnection(t *testing.T) {
	gateway := startGateway(t, "hello from inside")
	cfg := config{
		Gateway:  gateway.address,
		Username: "ac000000@uni-stuttgart.de",
		Password: "correct horse",
		Group:    "USTUTT",
		CA:       gateway.ca,
		Allow:    []string{"note.internal:8080"},
	}
	cfg.Socks.Username = "note"
	cfg.Socks.Password = "opensesame"

	port := run(t, cfg)

	body := get(t, port, cfg, "note.internal:8080")
	if !strings.Contains(body, "hello from inside") {
		t.Fatalf("the tunnel carried %q", body)
	}
}

func TestTheProxyRefusesADestinationThatIsNotTheServer(t *testing.T) {
	gateway := startGateway(t, "hello")
	cfg := config{Gateway: gateway.address, Username: "u", Password: "p", CA: gateway.ca, Allow: []string{"note.internal:8080"}}
	cfg.Socks.Username = "note"
	cfg.Socks.Password = "opensesame"
	port := run(t, cfg)

	client := socksConnect(t, port, cfg.Socks.Username, cfg.Socks.Password, "intranet.example.org", 443)
	defer client.Close()
	answer := make([]byte, 10)
	if _, err := io.ReadFull(client, answer); err != nil {
		t.Fatalf("no reply: %v", err)
	}
	if answer[1] != replyNotAllowed {
		t.Fatalf("the proxy answered %d, not a refusal", answer[1])
	}
}

func TestTheProxyRefusesTheWrongPassword(t *testing.T) {
	gateway := startGateway(t, "hello")
	cfg := config{Gateway: gateway.address, Username: "u", Password: "p", CA: gateway.ca, Allow: []string{"note.internal:8080"}}
	cfg.Socks.Username = "note"
	cfg.Socks.Password = "opensesame"
	port := run(t, cfg)

	client, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err := client.Write([]byte{socksVersion, 1, methodUserPass}); err != nil {
		t.Fatal(err)
	}
	greeting := make([]byte, 2)
	if _, err := io.ReadFull(client, greeting); err != nil {
		t.Fatal(err)
	}
	request := []byte{authVersion, 4}
	request = append(request, []byte("note")...)
	request = append(request, 5)
	request = append(request, []byte("wrong")...)
	if _, err := client.Write(request); err != nil {
		t.Fatal(err)
	}
	answer := make([]byte, 2)
	if _, err := io.ReadFull(client, answer); err != nil {
		t.Fatal(err)
	}
	if answer[1] == 0 {
		t.Fatal("the proxy accepted the wrong password")
	}
}

func TestABadPasswordIsReportedAsTheGatewayPutIt(t *testing.T) {
	gateway := startGateway(t, "hello")
	gateway.refuse = "Login failed."
	cfg := config{Gateway: gateway.address, Username: "u", Password: "p", CA: gateway.ca, Allow: []string{"note.internal:8080"}}

	_, err := dialGateway(cfg, &logger{out: io.Discard})
	if err == nil {
		t.Fatal("a refused sign-in looked like a success")
	}
	if !strings.Contains(err.Error(), "Login failed.") {
		t.Fatalf("the reason was lost: %v", err)
	}
}

func TestAnUnknownGroupIsReportedWithTheOnesThatExist(t *testing.T) {
	gateway := startGateway(t, "hello")
	cfg := config{Gateway: gateway.address, Username: "u", Password: "p", Group: "ELSEWHERE", CA: gateway.ca, Allow: []string{"note.internal:8080"}}

	_, err := dialGateway(cfg, &logger{out: io.Discard})
	if err == nil || !strings.Contains(err.Error(), "USTUTT") {
		t.Fatalf("expected the available groups, got %v", err)
	}
}

func TestTheOpaqueBlobGoesBackWhole(t *testing.T) {
	gateway := startGateway(t, "hello")
	cfg := config{Gateway: gateway.address, Username: "u", Password: "p", CA: gateway.ca, Allow: []string{"note.internal:8080"}}
	tunnel, err := dialGateway(cfg, &logger{out: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	defer tunnel.close()

	// The handle is the field an implementation that rebuilds the blob from the three documented
	// fields would drop, and the gateway needs it to recognise the session.
	if !strings.Contains(gateway.reply, "<aggauth-handle>601254</aggauth-handle>") {
		t.Fatalf("the opaque blob did not come back whole: %s", gateway.reply)
	}
}

func TestAMaskBecomesAPrefixLength(t *testing.T) {
	for mask, bits := range map[string]int{
		"255.255.255.255": 32,
		"255.255.255.0":   24,
		"255.255.0.0":     16,
		"255.192.0.0":     10,
		"":                32,
	} {
		if got := maskBits(mask); got != bits {
			t.Errorf("%q became /%d, expected /%d", mask, got, bits)
		}
	}
}

func TestAFrameThatIsNotAFrameStopsTheTunnel(t *testing.T) {
	// A stream that has lost its place cannot be recovered by looking for the next "STF": whatever
	// was found would be injected into the network stack as though it were a packet.
	client, server := net.Pipe()
	tun := &tunnel{br: bufio.NewReader(client), cfg: tunnelConfig{MTU: 1399}}
	go func() {
		_, _ = server.Write([]byte{'X', 'X', 'X', 0x01, 0x00, 0x00, 0x00, 0x00})
	}()
	if _, _, err := tun.readFrame(make([]byte, 2000)); err == nil {
		t.Fatal("nonsense was accepted as a packet")
	}
}

// --- the machinery ---------------------------------------------------------------------------------

// run starts the tunnel exactly as `main` does, and gives back the proxy's port.
func run(t *testing.T, cfg config) int {
	t.Helper()
	tunnel, err := dialGateway(cfg, &logger{out: io.Discard})
	if err != nil {
		t.Fatalf("cannot open the tunnel: %v", err)
	}
	link, err := newNetwork(tunnel, &logger{out: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(link.close)
	proxy, err := newProxy(link, cfg, &logger{out: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go proxy.serve(listener)
	return listener.Addr().(*net.TCPAddr).Port
}

func get(t *testing.T, port int, cfg config, destination string) string {
	t.Helper()
	host, rawPort, _ := net.SplitHostPort(destination)
	number, _ := net.LookupPort("tcp", rawPort)
	conn := socksConnect(t, port, cfg.Socks.Username, cfg.Socks.Password, host, uint16(number))
	defer conn.Close()

	answer := make([]byte, 10)
	if _, err := io.ReadFull(conn, answer); err != nil {
		t.Fatalf("the proxy said nothing: %v", err)
	}
	if answer[1] != replySucceeded {
		t.Fatalf("the proxy refused with %d", answer[1])
	}
	if _, err := fmt.Fprintf(conn, "GET / HTTP/1.0\r\nHost: %s\r\n\r\n", host); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	body, err := io.ReadAll(conn)
	if err != nil {
		t.Fatalf("the answer did not arrive: %v", err)
	}
	return string(body)
}

func socksConnect(t *testing.T, port int, username, password, host string, remote uint16) net.Conn {
	t.Helper()
	conn, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	if _, err := conn.Write([]byte{socksVersion, 1, methodUserPass}); err != nil {
		t.Fatal(err)
	}
	greeting := make([]byte, 2)
	if _, err := io.ReadFull(conn, greeting); err != nil {
		t.Fatal(err)
	}
	if greeting[1] != methodUserPass {
		t.Fatalf("the proxy offered method %d", greeting[1])
	}
	request := []byte{authVersion, byte(len(username))}
	request = append(request, username...)
	request = append(request, byte(len(password)))
	request = append(request, password...)
	if _, err := conn.Write(request); err != nil {
		t.Fatal(err)
	}
	answer := make([]byte, 2)
	if _, err := io.ReadFull(conn, answer); err != nil {
		t.Fatal(err)
	}
	if answer[1] != 0 {
		t.Fatal("the proxy refused the credential")
	}

	connect := []byte{socksVersion, commandConnect, 0x00, addressDomain, byte(len(host))}
	connect = append(connect, host...)
	connect = append(connect, byte(remote>>8), byte(remote))
	if _, err := conn.Write(connect); err != nil {
		t.Fatal(err)
	}
	return conn
}

// --- a gateway of our own ----------------------------------------------------------------------

type fakeGateway struct {
	address string
	ca      string
	// What the client sent as its authentication reply, so a test can look at it.
	reply string
	// When set, the gateway rejects the sign-in with this message instead of issuing a session.
	refuse string
	// When set, every request but the tunnel is answered with a redirect to this address — which is
	// what `vpn2.example.org` does, naming a different worker every time.
	redirect string
	// "asa" asks for everything in one form; "ocserv" asks for the username, then the password,
	// carrying its state in a cookie between them. Both are real, and they are the two this has to
	// work against.
	style string
	// What the client sent back on the second step, so a test can check the cookie made it home.
	returned string
	// The field the gateway asks for that this app has no answer to, when a test wants one.
	demand string
}

func startGateway(t *testing.T, greeting string) *fakeGateway {
	t.Helper()
	certificate, caPEM := selfSigned(t)
	listener, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{certificate}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })

	gateway := &fakeGateway{address: listener.Addr().String(), ca: caPEM}
	far := farSide(t, greeting)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go gateway.serve(conn, far)
		}
	}()
	return gateway
}

func (g *fakeGateway) serve(conn net.Conn, far *channel.Endpoint) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	step := 0
	for {
		request, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		body, _ := io.ReadAll(request.Body)

		if request.Method == "CONNECT" {
			// The session has to come back as a cookie, whichever way it was issued.
			if !strings.Contains(request.Header.Get("Cookie"), "webvpn=a-session") {
				fmt.Fprintf(conn, "HTTP/1.1 401 Unauthorized\r\n\r\n")
				return
			}
			fmt.Fprintf(conn, "HTTP/1.1 200 OK\r\n")
			fmt.Fprintf(conn, "X-CSTP-Address: %s\r\n", clientAddress)
			fmt.Fprintf(conn, "X-CSTP-Netmask: 255.255.255.0\r\n")
			fmt.Fprintf(conn, "X-CSTP-MTU: 1399\r\n")
			fmt.Fprintf(conn, "X-CSTP-DNS: %s\r\n", serverAddress)
			fmt.Fprintf(conn, "X-CSTP-DPD: 30\r\n")
			fmt.Fprintf(conn, "X-CSTP-Keepalive: 20\r\n")
			fmt.Fprintf(conn, "\r\n")
			g.carry(conn, br, far)
			return
		}

		if g.redirect != "" {
			fmt.Fprintf(conn, "HTTP/1.1 302 Temporary moved\r\nLocation: https://%s/\r\nContent-Length: 0\r\n\r\n", g.redirect)
			continue
		}

		if g.demand != "" && strings.Contains(string(body), `type="init"`) {
			respond(conn, `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="auth-request">
<auth id="main"><message>Please enter your one-time code.</message>
<form method="post" action="/auth"><input type="text" name="`+g.demand+`" label="Code:" /></form></auth>
</config-auth>`)
			continue
		}

		if g.style == "ocserv" {
			g.serveOcserv(conn, string(body), request.Header.Get("Cookie"), &step)
			continue
		}

		if strings.Contains(string(body), `type="init"`) {
			respond(conn, `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="auth-request" aggregate-auth-version="2">
<opaque is-for="sg"><tunnel-group>USTUTT</tunnel-group><aggauth-handle>601254</aggauth-handle><config-hash>17803</config-hash></opaque>
<auth id="main"><form><input type="text" name="username"></input><input type="password" name="password"></input>
<select name="group_list"><option selected="true">USTUTT</option></select></form></auth>
</config-auth>`)
			continue
		}

		g.reply = string(body)
		if g.refuse != "" {
			respond(conn, `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="auth-request" aggregate-auth-version="2">
<auth id="main"><error id="88" param1="">`+g.refuse+`</error></auth>
</config-auth>`)
			continue
		}
		respond(conn, `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="complete" aggregate-auth-version="2">
<session-token>a-session</session-token>
</config-auth>`)
	}
}

/*
ocserv's login, which is the one `vpn2` puts in front of you: one question per exchange, with the
state of a half-finished sign-in in a cookie the client has to send back, and the session issued as
a cookie rather than as an element.
*/
func (g *fakeGateway) serveOcserv(conn net.Conn, body, cookie string, step *int) {
	switch *step {
	case 0:
		*step = 1
		respondWith(conn, "webvpncontext=half-way; Max-Age=300; Secure; HttpOnly", `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="auth-request">
<version who="sg">0.1(1)</version>
<auth id="main"><message>Please enter your username.</message>
<form method="post" action="/auth"><input type="text" name="username" label="Username:" /></form></auth>
</config-auth>`)
	case 1:
		*step = 2
		g.reply = body
		g.returned = cookie
		respond(conn, `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="auth-request">
<auth id="main"><message>Please enter your password.</message>
<form method="post" action="/auth"><input type="password" name="password" label="Password:" /></form></auth>
</config-auth>`)
	default:
		*step = 3
		if g.refuse != "" {
			respond(conn, `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="auth-request">
<auth id="main"><message>`+g.refuse+`</message>
<form method="post" action="/auth"><input type="password" name="password" label="Password:" /></form></auth>
</config-auth>`)
			return
		}
		respondWith(conn, "webvpn=a-session; Secure; HttpOnly", `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="complete">
</config-auth>`)
	}
}

func respond(conn net.Conn, body string) {
	respondWith(conn, "", body)
}

func respondWith(conn net.Conn, cookie, body string) {
	fmt.Fprintf(conn, "HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\nContent-Length: %d\r\n", len(body))
	if cookie != "" {
		fmt.Fprintf(conn, "Set-Cookie: %s\r\n", cookie)
	}
	fmt.Fprintf(conn, "\r\n%s", body)
}

// carry is the gateway being a network: frames in one direction become packets in the far stack, and
// packets out of it become frames back.
func (g *fakeGateway) carry(conn net.Conn, br *bufio.Reader, far *channel.Endpoint) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			var head [8]byte
			if _, err := io.ReadFull(br, head[:]); err != nil {
				return
			}
			length := int(binary.BigEndian.Uint16(head[4:6]))
			payload := make([]byte, length)
			if _, err := io.ReadFull(br, payload); err != nil {
				return
			}
			if head[6] != frameData || length == 0 {
				continue
			}
			packet := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(payload)})
			far.InjectInbound(ipv4.ProtocolNumber, packet)
			packet.DecRef()
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { <-done; cancel() }()
	for {
		packet := far.ReadContext(ctx)
		if packet == nil {
			return
		}
		view := packet.ToView()
		payload := view.AsSlice()
		frame := make([]byte, 8, 8+len(payload))
		copy(frame, []byte{'S', 'T', 'F', 0x01})
		binary.BigEndian.PutUint16(frame[4:6], uint16(len(payload)))
		frame = append(frame, payload...)
		_, err := conn.Write(frame)
		view.Release()
		packet.DecRef()
		if err != nil {
			return
		}
	}
}

// farSide is what lives inside the university: one web server and one name server, on a stack of
// their own, reachable only through the frames the gateway carries.
func farSide(t *testing.T, greeting string) *channel.Endpoint {
	t.Helper()
	s := stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol},
	})
	endpoint := channel.New(512, 1399, "")
	if err := s.CreateNIC(1, endpoint); err != nil {
		t.Fatalf("far side: %v", err)
	}
	address := tcpip.ProtocolAddress{
		Protocol: ipv4.ProtocolNumber,
		AddressWithPrefix: tcpip.AddressWithPrefix{
			Address:   tcpip.AddrFromSlice(net.ParseIP(serverAddress).To4()),
			PrefixLen: 24,
		},
	}
	if err := s.AddProtocolAddress(1, address, stack.AddressProperties{}); err != nil {
		t.Fatalf("far side: %v", err)
	}
	s.SetRouteTable([]tcpip.Route{{Destination: header.IPv4EmptySubnet, NIC: 1}})

	listener, err := gonet.ListenTCP(s, tcpip.FullAddress{NIC: 1, Port: 8080}, ipv4.ProtocolNumber)
	if err != nil {
		t.Fatalf("far side: %v", err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_, _ = bufio.NewReader(conn).ReadString('\n')
				fmt.Fprintf(conn, "HTTP/1.0 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(greeting), greeting)
			}()
		}
	}()

	resolver, err := gonet.DialUDP(s, &tcpip.FullAddress{NIC: 1, Port: 53}, nil, ipv4.ProtocolNumber)
	if err != nil {
		t.Fatalf("far side: %v", err)
	}
	t.Cleanup(func() { _ = resolver.Close() })
	go serveDNS(resolver)
	return endpoint
}

// serveDNS answers every A question with the far side's own address, which is the only address there
// is in this test's university.
func serveDNS(conn *gonet.UDPConn) {
	for {
		buf := make([]byte, 1500)
		read, from, err := conn.ReadFrom(buf)
		if err != nil {
			return
		}
		var question dnsmessage.Message
		if err := question.Unpack(buf[:read]); err != nil || len(question.Questions) == 0 {
			continue
		}
		reply := dnsmessage.Message{
			Header:    dnsmessage.Header{ID: question.Header.ID, Response: true, Authoritative: true},
			Questions: question.Questions,
			Answers: []dnsmessage.Resource{{
				Header: dnsmessage.ResourceHeader{
					Name:  question.Questions[0].Name,
					Type:  dnsmessage.TypeA,
					Class: dnsmessage.ClassINET,
					TTL:   60,
				},
				Body: &dnsmessage.AResource{A: [4]byte(net.ParseIP(serverAddress).To4())},
			}},
		}
		packed, err := reply.Pack()
		if err != nil {
			continue
		}
		_, _ = conn.WriteTo(packed, from)
	}
}

func selfSigned(t *testing.T) (tls.Certificate, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "a gateway"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, &template, &template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	var encoded bytes.Buffer
	if err := pem.Encode(&encoded, &pem.Block{Type: "CERTIFICATE", Bytes: der}); err != nil {
		t.Fatal(err)
	}
	certificate := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
	return certificate, encoded.String()
}

// --- the two gateways this has to work against -----------------------------------------------------

func TestALoadBalancerHandsUsToAWorker(t *testing.T) {
	// What `vpn2.example.org` is: not a gateway but a front door, which answers the first
	// request with the name of the worker that will do the work — a different one every time.
	worker := startGateway(t, "hello from inside")
	balancer := startGateway(t, "unused")
	balancer.redirect = worker.address

	cfg := config{
		Gateway:  balancer.address,
		Username: "u",
		Password: "p",
		CA:       balancer.ca + worker.ca,
		Allow:    []string{"note.internal:8080"},
	}
	cfg.Socks.Username = "note"
	cfg.Socks.Password = "opensesame"

	port := run(t, cfg)
	if body := get(t, port, cfg, "note.internal:8080"); !strings.Contains(body, "hello from inside") {
		t.Fatalf("the tunnel carried %q", body)
	}
}

func TestAGatewayThatAsksOneQuestionAtATime(t *testing.T) {
	// ocserv, which is what the workers behind `vpn2` run: the username, then the password, with the
	// half-finished sign-in held in a cookie and the session issued as one too.
	gateway := startGateway(t, "hello from inside")
	gateway.style = "ocserv"

	cfg := config{Gateway: gateway.address, Username: "ac000000", Password: "p", CA: gateway.ca, Allow: []string{"note.internal:8080"}}
	cfg.Socks.Username = "note"
	cfg.Socks.Password = "opensesame"

	port := run(t, cfg)
	if body := get(t, port, cfg, "note.internal:8080"); !strings.Contains(body, "hello from inside") {
		t.Fatalf("the tunnel carried %q", body)
	}
	// Without this the gateway does not know which half-finished login the password belongs to, and
	// the second step starts a third one.
	if !strings.Contains(gateway.returned, "webvpncontext=half-way") {
		t.Fatalf("the sign-in state did not come back: %q", gateway.returned)
	}
	// One question at a time means answering the question asked, not the whole form every time.
	if strings.Contains(gateway.reply, "<password>") {
		t.Fatalf("the password was sent when only the username was asked for: %s", gateway.reply)
	}
}

func TestAPasswordIsNotOfferedTwice(t *testing.T) {
	// ocserv asks again rather than saying no. Answering again is an infinite login instead of a
	// failed one — and a few rounds of that is how an account gets locked.
	gateway := startGateway(t, "hello")
	gateway.style = "ocserv"
	gateway.refuse = "Invalid password."

	cfg := config{Gateway: gateway.address, Username: "u", Password: "p", CA: gateway.ca, Allow: []string{"note.internal:8080"}}
	_, err := dialGateway(cfg, &logger{out: io.Discard})

	if err == nil {
		t.Fatal("a refused password looked like a session")
	}
	if !strings.Contains(err.Error(), "Invalid password.") {
		t.Fatalf("the gateway's own words were lost: %v", err)
	}
	var refused *refusal
	if !errors.As(err, &refused) {
		t.Fatal("a wrong password must be reported as a refusal, or the app will keep trying it")
	}
}

func TestAQuestionWithNowhereToTypeAnAnswer(t *testing.T) {
	// A gateway that starts asking for a one-time code breaks this, and there is nowhere to ask for
	// one: the tunnel is opened before there is a window. Saying so beats failing in the tunnel.
	gateway := startGateway(t, "hello")
	gateway.demand = "otp"

	cfg := config{Gateway: gateway.address, Username: "u", Password: "p", CA: gateway.ca, Allow: []string{"note.internal:8080"}}
	_, err := dialGateway(cfg, &logger{out: io.Discard})

	if err == nil || !strings.Contains(err.Error(), "one-time code") {
		t.Fatalf("expected the gateway's own message, got %v", err)
	}
	var refused *refusal
	if !errors.As(err, &refused) {
		t.Fatal("something nobody can answer must not be retried for ever")
	}
}
