package main

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/textproto"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

/*
The AnyConnect (CSTP) client protocol, as much of it as one connection to one gateway needs.

The shape is always the same, and the details are not:

 1. POST a `<config-auth type="init">` document. The gateway answers with a form.
 2. Fill the form in and POST it back, as many times as it asks. Answer with a session token.
 3. `CONNECT /CSCOSSLC/tunnel`, carrying the token as a cookie. From the response's blank line
    onwards the connection is no longer HTTP: it is a stream of framed IP packets.

The two gateways this was written against differ in every part of step 1 and 2, which is why none of
it is hard-coded:

  - `vpn1.example.org` is a Cisco ASA. It answers with **one** form asking for a username, a
    password and a group at once, and with an `<opaque>` blob of its own state that has to come back
    verbatim.
  - `vpn2.example.org` is a **load balancer in front of ocserv**. It answers the first
    request with a redirect naming a worker — a different one each time — and the worker then asks
    **one question per exchange**: the username, then the password, carrying its state in a
    `webvpncontext` cookie between them.

So: redirects are followed, cookies are kept, and each form is answered with the fields it actually
names rather than with the fields either implementation happens to want.

Written from the protocol draft (draft-mavrogiannopoulos-openconnect-04) and checked against what
both of those gateways answer.
*/

// The version we claim to be. Gateways do refuse clients they think are too old, and this is the
// number in the release Cisco's own client was shipping when this was written.
const agentVersion = "4.10.05111"

const userAgent = "AnyConnect Windows " + agentVersion

// How far to follow a load balancer, and how many questions to answer before deciding that the
// gateway is asking something this program cannot answer.
const (
	maxRedirects = 4
	maxSteps     = 6
)

// refusal is a sign-in the gateway rejected, as opposed to a gateway that could not be reached. The
// difference matters to the supervisor: one of these will keep being refused until somebody types a
// new password, and retrying it every few seconds locks the account instead.
type refusal struct{ reason string }

func (r *refusal) Error() string { return r.reason }

// What the gateway says about the tunnel once it is up.
type tunnelConfig struct {
	Address   netip.Addr
	PrefixLen int
	MTU       int
	DNS       []netip.Addr
	DPD       time.Duration
	Keepalive time.Duration
}

type tunnel struct {
	conn *tls.Conn
	br   *bufio.Reader
	cfg  tunnelConfig

	// One writer at a time: the packet pump, the keepalive timer and the disconnect on shutdown all
	// write frames, and a half-written frame desynchronises the stream for good.
	write sync.Mutex
}

// The parts of the gateway's XML this needs.
//
// `Opaque` is deliberately kept as raw inner XML rather than as fields: it is the gateway's own state
// (a tunnel group, a handle, a config hash), it differs between implementations, and the only correct
// thing to do with it is hand it back unchanged. Rebuilding it from the three fields everybody
// documents drops the ones they do not — the ASA puts an `aggauth-handle` in there.
type authDocument struct {
	XMLName xml.Name `xml:"config-auth"`
	Type    string   `xml:"type,attr"`
	Opaque  struct {
		Raw string `xml:",innerxml"`
	} `xml:"opaque"`
	Auth struct {
		ID      string `xml:"id,attr"`
		Message string `xml:"message"`
		Error   struct {
			Text   string `xml:",chardata"`
			Param1 string `xml:"param1,attr"`
		} `xml:"error"`
		Form struct {
			Action string `xml:"action,attr"`
			Inputs []struct {
				Type string `xml:"type,attr"`
				Name string `xml:"name,attr"`
			} `xml:"input"`
			Groups []string `xml:"select>option"`
		} `xml:"form"`
	} `xml:"auth"`
	SessionToken string `xml:"session-token"`
}

// dialGateway authenticates and opens the tunnel. Everything it returns is live: the caller owns the
// connection and must close it.
func dialGateway(cfg config, log *logger) (*tunnel, error) {
	host, err := gatewayAddress(cfg.Gateway)
	if err != nil {
		return nil, err
	}
	roots, err := cfg.rootCAs()
	if err != nil {
		return nil, err
	}

	// The address in the settings may be a load balancer rather than a gateway, in which case it
	// answers with the name of the worker that will actually do this — a different one each time.
	// Everything after that, the tunnel included, belongs to the worker.
	for redirect := 0; redirect <= maxRedirects; redirect++ {
		opened, elsewhere, err := signIn(cfg, host, roots, log)
		if err != nil {
			return nil, err
		}
		if elsewhere == "" {
			return opened, nil
		}
		log.printf("handed on to %s", elsewhere)
		host = elsewhere
	}
	return nil, fmt.Errorf("the VPN gateway kept sending us somewhere else")
}

// signIn does the whole exchange against one host. A non-empty second return means that host was a
// load balancer and named another; nothing was opened and the caller should start again there.
func signIn(cfg config, host string, roots *x509.CertPool, log *logger) (*tunnel, string, error) {
	name, _, err := net.SplitHostPort(host)
	if err != nil {
		return nil, "", fmt.Errorf("gateway address %q: %w", host, err)
	}
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 15 * time.Second}, "tcp", host, &tls.Config{
		ServerName: name,
		RootCAs:    roots,
		MinVersion: tls.VersionTLS12,
	})
	if err != nil {
		return nil, "", fmt.Errorf("cannot reach the VPN gateway: %w", err)
	}
	ok := false
	defer func() {
		if !ok {
			_ = conn.Close()
		}
	}()
	// Only until the tunnel is up. The packet loop sets its own deadlines, driven by the gateway's
	// dead-peer-detection interval rather than by a fixed number.
	_ = conn.SetDeadline(time.Now().Add(45 * time.Second))
	br := bufio.NewReaderSize(conn, 32*1024)

	// ocserv keeps the state of a part-finished sign-in in a cookie (`webvpncontext`) and expects it
	// back with the next answer. The ASA does not use one. Keeping whatever is set costs nothing and
	// is the difference between a two-step login working and looping.
	jar := map[string]string{}

	document, elsewhere, err := post(conn, br, host, "/", initDocument(cfg, name), jar)
	if err != nil {
		return nil, "", err
	}
	if elsewhere != "" {
		return nil, elsewhere, nil
	}

	group := cfg.Group
	if groups := document.Auth.Form.Groups; len(groups) > 0 {
		if group == "" {
			group = groups[0]
		} else if !contains(groups, group) {
			return nil, "", &refusal{fmt.Sprintf("no such group %q; the gateway offers: %s", group, strings.Join(groups, ", "))}
		}
	}

	// One question at a time, for as many as it asks. An ASA asks once for everything; ocserv asks
	// for the username, then the password.
	answered := map[string]bool{}
	for step := 0; document.Type == "auth-request"; step++ {
		if step >= maxSteps {
			return nil, "", &refusal{"the gateway kept asking for more than a username and a password"}
		}
		if text := strings.TrimSpace(document.Auth.Error.Text); text != "" {
			return nil, "", &refusal{"the gateway refused the sign-in: " + text}
		}
		body, err := answer(cfg, document, group, answered)
		if err != nil {
			return nil, "", err
		}
		action := document.Auth.Form.Action
		if action == "" {
			action = "/"
		}
		document, elsewhere, err = post(conn, br, host, action, body, jar)
		if err != nil {
			return nil, "", err
		}
		if elsewhere != "" {
			// A gateway that redirects in the middle of a login is not something either of these
			// does, and following it would mean starting the login again with the answers already
			// given. Saying so is better than a loop.
			return nil, "", fmt.Errorf("the VPN gateway moved us mid-way through signing in")
		}
	}

	token := document.SessionToken
	if token == "" {
		// ocserv does not put the session in the document; it sets a cookie and expects the client to
		// have noticed.
		token = jar["webvpn"]
	}
	if token == "" {
		return nil, "", &refusal{"the gateway accepted the sign-in but issued no session"}
	}

	config, err := openTunnel(conn, br, host, name, token)
	if err != nil {
		return nil, "", err
	}
	log.printf("tunnel up on %s: %s/%d mtu %d", name, config.Address, config.PrefixLen, config.MTU)
	ok = true
	return &tunnel{conn: conn, br: br, cfg: config}, "", nil
}

/*
answer fills in the form the gateway sent, with the fields it actually named.

Two rules, and both of them are about not looping. A field this program has no answer for is a
refusal rather than a guess — a gateway asking for a one-time code is asking something there is
nowhere to type, since this runs before there is a window. And nothing is answered twice: a gateway
that asks for the password again is a gateway that did not like it the first time, and answering
again would be an infinite login rather than a failed one.
*/
func answer(cfg config, document *authDocument, group string, answered map[string]bool) (string, error) {
	fields := make([]string, 0, 2)
	for _, input := range document.Auth.Form.Inputs {
		name := strings.ToLower(input.Name)
		kind := strings.ToLower(input.Type)
		switch {
		case kind == "password" || name == "password":
			if answered["password"] {
				return "", &refusal{message(document, "the gateway would not accept the password")}
			}
			answered["password"] = true
			fields = append(fields, "<password>"+escape(cfg.Password)+"</password>")
		case name == "username" || kind == "text" && name == "":
			if answered["username"] {
				return "", &refusal{message(document, "the gateway would not accept the username")}
			}
			answered["username"] = true
			fields = append(fields, "<username>"+escape(cfg.Username)+"</username>")
		default:
			return "", &refusal{message(document, fmt.Sprintf("the gateway asked for %q, which this app cannot answer", input.Name))}
		}
	}
	if len(fields) == 0 {
		return "", &refusal{message(document, "the gateway asked for something this app cannot answer")}
	}

	body := `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="auth-reply" aggregate-auth-version="2">
<version who="vpn">` + agentVersion + `</version>
<device-id>win</device-id>
`
	if opaque := strings.TrimSpace(document.Opaque.Raw); opaque != "" {
		body += `<opaque is-for="sg">` + document.Opaque.Raw + `</opaque>` + "\n"
	}
	body += "<auth>\n" + strings.Join(fields, "\n") + "\n</auth>\n"
	if group != "" && len(document.Auth.Form.Groups) > 0 {
		body += `<group-select>` + escape(group) + `</group-select>` + "\n"
	}
	return body + `</config-auth>`, nil
}

// message prefers what the gateway said over what this program guessed, because the gateway is the
// one that knows.
func message(document *authDocument, fallback string) string {
	if said := strings.TrimSpace(document.Auth.Message); said != "" {
		return said
	}
	return fallback
}

// post writes one `config-auth` document and reads the answer, on the connection the whole exchange
// shares. A non-empty second return is a redirect: the host it names, with a port.
func post(conn net.Conn, br *bufio.Reader, host, path, body string, jar map[string]string) (*authDocument, string, error) {
	request, err := http.NewRequest("POST", "https://"+host+path, strings.NewReader(body))
	if err != nil {
		return nil, "", err
	}
	request.Header.Set("User-Agent", userAgent)
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("Accept", "*/*")
	// Not `Set`: Go would title-case these into `X-Transcend-Version`, and gateways have been known
	// to look for the spelling their own client sends.
	request.Header["X-Transcend-Version"] = []string{"1"}
	request.Header["X-Aggregate-Auth"] = []string{"1"}
	if len(jar) > 0 {
		pairs := make([]string, 0, len(jar))
		for name, value := range jar {
			pairs = append(pairs, name+"="+value)
		}
		request.Header.Set("Cookie", strings.Join(pairs, "; "))
	}

	if err := request.Write(conn); err != nil {
		return nil, "", fmt.Errorf("cannot talk to the VPN gateway: %w", err)
	}
	response, err := http.ReadResponse(br, request)
	if err != nil {
		return nil, "", fmt.Errorf("the VPN gateway said nothing intelligible: %w", err)
	}
	defer response.Body.Close()
	// Bounded: this is a login form, and an endless one would otherwise be an endless read.
	payload, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return nil, "", err
	}
	for _, cookie := range response.Cookies() {
		if cookie.Value == "" || cookie.MaxAge < 0 {
			delete(jar, cookie.Name)
			continue
		}
		jar[cookie.Name] = cookie.Value
	}

	if location := response.Header.Get("Location"); response.StatusCode/100 == 3 && location != "" {
		elsewhere, err := redirectTarget(location)
		if err != nil {
			return nil, "", err
		}
		return nil, elsewhere, nil
	}
	if response.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("the VPN gateway answered %s", response.Status)
	}

	document := new(authDocument)
	if err := xml.Unmarshal(payload, document); err != nil {
		return nil, "", fmt.Errorf("the VPN gateway's answer could not be read: %w", err)
	}
	return document, "", nil
}

func redirectTarget(location string) (string, error) {
	target, err := url.Parse(location)
	if err != nil || target.Host == "" {
		return "", fmt.Errorf("the VPN gateway sent us to %q, which is not a gateway", location)
	}
	if target.Port() == "" {
		return net.JoinHostPort(target.Hostname(), "443"), nil
	}
	return target.Host, nil
}

func gatewayAddress(configured string) (string, error) {
	host := strings.TrimSpace(configured)
	host = strings.TrimPrefix(strings.TrimPrefix(host, "https://"), "http://")
	host = strings.TrimSuffix(host, "/")
	if host == "" {
		return "", errors.New("no VPN gateway was configured")
	}
	if !strings.Contains(host, ":") {
		host = net.JoinHostPort(host, "443")
	}
	if _, _, err := net.SplitHostPort(host); err != nil {
		return "", fmt.Errorf("gateway address %q: %w", configured, err)
	}
	return host, nil
}

func initDocument(cfg config, name string) string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<config-auth client="vpn" type="init" aggregate-auth-version="2">
<version who="vpn">` + agentVersion + `</version>
<device-id>win</device-id>
<group-access>https://` + escape(name) + `</group-access>
</config-auth>`
}

// openTunnel is the `CONNECT`, and the point where the connection stops being HTTP.
//
// The response is read by hand rather than with `http.ReadResponse`, because what follows the blank
// line is not a body: it is the tunnel. Handing the reader to something that might decide there is a
// body to consume would eat the first packets.
func openTunnel(conn net.Conn, br *bufio.Reader, host, name, token string) (tunnelConfig, error) {
	var request bytes.Buffer
	fmt.Fprintf(&request, "CONNECT /CSCOSSLC/tunnel HTTP/1.1\r\n")
	fmt.Fprintf(&request, "Host: %s\r\n", host)
	fmt.Fprintf(&request, "User-Agent: %s\r\n", userAgent)
	fmt.Fprintf(&request, "Cookie: webvpn=%s\r\n", token)
	fmt.Fprintf(&request, "X-CSTP-Version: 1\r\n")
	fmt.Fprintf(&request, "X-CSTP-Hostname: %s\r\n", clientHostname())
	fmt.Fprintf(&request, "X-CSTP-Address-Type: IPv4\r\n")
	fmt.Fprintf(&request, "X-CSTP-Full-IPv6-Capability: false\r\n")
	fmt.Fprintf(&request, "X-CSTP-Base-MTU: %d\r\n", requestedMTU)
	fmt.Fprintf(&request, "X-CSTP-MTU: %d\r\n", requestedMTU)
	// No `X-DTLS-Master-Secret`, so no second channel over UDP is negotiated. The tunnel carries one
	// TLS connection to one server and no realtime traffic; a UDP path would buy nothing and would be
	// another thing to keep alive through a captive network that may not pass UDP at all.
	fmt.Fprintf(&request, "\r\n")

	if _, err := conn.Write(request.Bytes()); err != nil {
		return tunnelConfig{}, err
	}

	tp := textproto.NewReader(br)
	status, err := tp.ReadLine()
	if err != nil {
		return tunnelConfig{}, fmt.Errorf("the VPN gateway closed the connection: %w", err)
	}
	if !strings.HasPrefix(status, "HTTP/1.1 200") && !strings.HasPrefix(status, "HTTP/1.0 200") {
		return tunnelConfig{}, fmt.Errorf("the VPN gateway refused the tunnel: %s", strings.TrimPrefix(status, "HTTP/1.1 "))
	}
	headers, err := tp.ReadMIMEHeader()
	if err != nil {
		return tunnelConfig{}, err
	}

	address, err := netip.ParseAddr(headers.Get("X-Cstp-Address"))
	if err != nil {
		return tunnelConfig{}, fmt.Errorf("the VPN gateway assigned no usable address: %w", err)
	}
	config := tunnelConfig{
		Address:   address,
		PrefixLen: maskBits(headers.Get("X-Cstp-Netmask")),
		MTU:       atoiOr(headers.Get("X-Cstp-Mtu"), requestedMTU),
		DPD:       time.Duration(atoiOr(headers.Get("X-Cstp-Dpd"), 30)) * time.Second,
		Keepalive: time.Duration(atoiOr(headers.Get("X-Cstp-Keepalive"), 20)) * time.Second,
	}
	for _, value := range headers.Values("X-Cstp-Dns") {
		for _, field := range strings.Fields(strings.ReplaceAll(value, ",", " ")) {
			if server, err := netip.ParseAddr(field); err == nil && server.Is4() {
				config.DNS = append(config.DNS, server)
			}
		}
	}
	return config, nil
}

// --- the framed channel ---------------------------------------------------------------------------

// Every packet in either direction carries this eight-byte header: "STF\x01", a big-endian length,
// a type, and a byte that is always zero.
const (
	frameData       = 0x00
	frameDPDRequest = 0x03
	frameDPDReply   = 0x04
	frameDisconnect = 0x05
	frameKeepalive  = 0x07
	frameTerminate  = 0x09
)

// 1399 is what Cisco's own client asks for: it leaves room for the frame header, the TLS record and
// the outer IP and TCP headers inside a 1500-byte path.
const requestedMTU = 1399

var frameMagic = [4]byte{'S', 'T', 'F', 0x01}

func (t *tunnel) readFrame(into []byte) (byte, []byte, error) {
	var header [8]byte
	if _, err := io.ReadFull(t.br, header[:]); err != nil {
		return 0, nil, err
	}
	if header[0] != frameMagic[0] || header[1] != frameMagic[1] || header[2] != frameMagic[2] || header[3] != frameMagic[3] {
		// Recovering would mean guessing where the next frame starts, and a guess that is wrong
		// injects whatever it found into the network stack as if it were a packet.
		return 0, nil, fmt.Errorf("the tunnel sent something that is not a packet (%x)", header[:4])
	}
	length := int(binary.BigEndian.Uint16(header[4:6]))
	if length > len(into) {
		return 0, nil, fmt.Errorf("the tunnel sent a %d-byte packet, larger than the agreed %d", length, len(into))
	}
	if _, err := io.ReadFull(t.br, into[:length]); err != nil {
		return 0, nil, err
	}
	return header[6], into[:length], nil
}

func (t *tunnel) writeFrame(kind byte, payload []byte) error {
	var header [8]byte
	copy(header[:4], frameMagic[:])
	binary.BigEndian.PutUint16(header[4:6], uint16(len(payload)))
	header[6] = kind

	t.write.Lock()
	defer t.write.Unlock()
	if _, err := t.conn.Write(append(header[:], payload...)); err != nil {
		return err
	}
	return nil
}

// close says goodbye before hanging up, so the gateway frees the session now rather than when it
// times out. A failure here is not worth reporting: the connection is going either way.
func (t *tunnel) close() {
	_ = t.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	_ = t.writeFrame(frameDisconnect, nil)
	_ = t.conn.Close()
}

// --- small things ---------------------------------------------------------------------------------

func escape(value string) string {
	var out bytes.Buffer
	_ = xml.EscapeText(&out, []byte(value))
	return out.String()
}

func (c config) rootCAs() (*x509.CertPool, error) {
	if strings.TrimSpace(c.CA) == "" {
		return nil, nil // the system's roots, which is what a real gateway is signed by
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM([]byte(c.CA)) {
		return nil, errors.New("the configured certificate authority could not be read")
	}
	return pool, nil
}

func maskBits(mask string) int {
	address, err := netip.ParseAddr(mask)
	if err != nil || !address.Is4() {
		// A gateway that hands out an address without a mask means "just this one".
		return 32
	}
	bits := 0
	for _, octet := range address.As4() {
		for b := 7; b >= 0; b-- {
			if octet&(1<<b) == 0 {
				return bits
			}
			bits++
		}
	}
	return bits
}

func atoiOr(value string, fallback int) int {
	parsed, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil || parsed <= 0 {
		return fallback
	}
	return parsed
}

func contains(values []string, wanted string) bool {
	for _, value := range values {
		if value == wanted {
			return true
		}
	}
	return false
}

func clientHostname() string {
	name, err := osHostname()
	if err != nil || name == "" {
		return "note"
	}
	return name
}
