package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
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
The TCP/IP stack, in this process.

The gateway hands us IP packets. An operating system would put them on a virtual network interface
and let its own stack turn them into connections — but creating one of those on Windows means
installing a driver, which means administrator rights, which means the app could not connect on its
own (ADR 0048). So the stack is here instead: gVisor's netstack, with a "channel" link endpoint whose
two ends are the tunnel's read and write loops.

The practical difference is worth stating plainly. Nothing outside this process can send a packet
through here. There is no route to add, none to leave behind if the app is killed, and no window in
which the machine's DNS or default gateway belongs to the university instead of to the user.
*/

const nicID = 1

type network struct {
	stack  *stack.Stack
	tunnel *tunnel
	log    *logger

	// The gateway's own resolvers, reached through the tunnel. A name inside the university may not
	// resolve outside it, and one that resolves both ways may resolve to an address that is only
	// reachable from inside — so the lookup has to happen on this side of the tunnel too.
	resolvers []netip.Addr

	closed chan struct{}
	failed chan error
}

func newNetwork(t *tunnel, log *logger) (*network, error) {
	s := stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol},
	})

	// A window this size is what keeps a document sync from being limited by the round trip to the
	// university rather than by the link. The defaults are tuned for a sandbox on the same machine.
	receive := tcpip.TCPReceiveBufferSizeRangeOption{Min: 4 << 10, Default: 512 << 10, Max: 2 << 20}
	if err := s.SetTransportProtocolOption(tcp.ProtocolNumber, &receive); err != nil {
		return nil, fmt.Errorf("receive buffer: %v", err)
	}
	send := tcpip.TCPSendBufferSizeRangeOption{Min: 4 << 10, Default: 512 << 10, Max: 2 << 20}
	if err := s.SetTransportProtocolOption(tcp.ProtocolNumber, &send); err != nil {
		return nil, fmt.Errorf("send buffer: %v", err)
	}
	sack := tcpip.TCPSACKEnabled(true)
	if err := s.SetTransportProtocolOption(tcp.ProtocolNumber, &sack); err != nil {
		return nil, fmt.Errorf("selective acknowledgement: %v", err)
	}

	// The queue is packets, not bytes: it is what absorbs a burst from the stack while the TLS write
	// is in progress. The link address is empty on purpose — there is no Ethernet here, the tunnel
	// carries bare IP.
	endpoint := channel.New(512, uint32(t.cfg.MTU), "")
	if err := s.CreateNIC(nicID, endpoint); err != nil {
		return nil, fmt.Errorf("cannot create the tunnel interface: %v", err)
	}
	address := tcpip.ProtocolAddress{
		Protocol: ipv4.ProtocolNumber,
		AddressWithPrefix: tcpip.AddressWithPrefix{
			Address:   tcpip.AddrFromSlice(t.cfg.Address.AsSlice()),
			PrefixLen: t.cfg.PrefixLen,
		},
	}
	if err := s.AddProtocolAddress(nicID, address, stack.AddressProperties{}); err != nil {
		return nil, fmt.Errorf("cannot take the address the gateway assigned: %v", err)
	}
	// Everything goes to the tunnel. Which of it the gateway is willing to forward is the gateway's
	// decision, and split-tunnel gateways say so by dropping the rest; but this stack has exactly one
	// interface, so there is nowhere else a packet could go anyway.
	s.SetRouteTable([]tcpip.Route{{Destination: header.IPv4EmptySubnet, NIC: nicID}})

	n := &network{
		stack:     s,
		tunnel:    t,
		log:       log,
		resolvers: t.cfg.DNS,
		closed:    make(chan struct{}),
		failed:    make(chan error, 2),
	}
	go n.fromTunnel(endpoint)
	go n.toTunnel(endpoint)
	go n.keepAlive()
	return n, nil
}

// fromTunnel reads frames off the TLS connection and injects the packets among them into the stack.
func (n *network) fromTunnel(endpoint *channel.Endpoint) {
	// One buffer, reused: `InjectInbound` copies what it is given into a packet buffer.
	packet := make([]byte, n.tunnel.cfg.MTU+64)
	// A tunnel that has said nothing for two dead-peer-detection intervals is a tunnel that is gone,
	// whether or not the TCP connection under it has noticed.
	idle := 2*n.tunnel.cfg.DPD + 5*time.Second
	for {
		_ = n.tunnel.conn.SetReadDeadline(time.Now().Add(idle))
		kind, payload, err := n.tunnel.readFrame(packet)
		if err != nil {
			n.fail(fmt.Errorf("the tunnel closed: %w", err))
			return
		}
		switch kind {
		case frameData:
			if len(payload) == 0 {
				continue
			}
			buf := stack.NewPacketBuffer(stack.PacketBufferOptions{
				Payload: buffer.MakeWithData(payload),
			})
			endpoint.InjectInbound(ipv4.ProtocolNumber, buf)
			buf.DecRef()
		case frameDPDRequest:
			// The reply carries the request's own bytes back.
			if err := n.tunnel.writeFrame(frameDPDReply, payload); err != nil {
				n.fail(err)
				return
			}
		case frameDPDReply, frameKeepalive:
			// Nothing to do: the read above already counted as the sign of life.
		case frameDisconnect, frameTerminate:
			n.fail(errors.New("the gateway ended the session"))
			return
		}
	}
}

// toTunnel takes packets the stack has produced and frames them onto the TLS connection.
func (n *network) toTunnel(endpoint *channel.Endpoint) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-n.closed
		cancel()
		endpoint.Close()
	}()
	for {
		packet := endpoint.ReadContext(ctx)
		if packet == nil {
			return
		}
		view := packet.ToView()
		err := n.tunnel.writeFrame(frameData, view.AsSlice())
		view.Release()
		packet.DecRef()
		if err != nil {
			n.fail(fmt.Errorf("the tunnel closed: %w", err))
			return
		}
	}
}

// keepAlive stops the gateway, and every stateful firewall between here and it, from deciding an idle
// tunnel is a dead one.
func (n *network) keepAlive() {
	every := n.tunnel.cfg.Keepalive
	if every <= 0 {
		every = 20 * time.Second
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-n.closed:
			return
		case <-ticker.C:
			if err := n.tunnel.writeFrame(frameKeepalive, nil); err != nil {
				n.fail(err)
				return
			}
		}
	}
}

func (n *network) fail(err error) {
	select {
	case n.failed <- err:
	default:
	}
}

// wait blocks until the tunnel stops working, and says why.
func (n *network) wait() error {
	select {
	case err := <-n.failed:
		return err
	case <-n.closed:
		return nil
	}
}

func (n *network) close() {
	select {
	case <-n.closed:
		return
	default:
	}
	close(n.closed)
	n.tunnel.close()
}

// dial opens a TCP connection through the tunnel.
func (n *network) dial(ctx context.Context, address netip.Addr, port uint16) (net.Conn, error) {
	if !address.Is4() {
		return nil, fmt.Errorf("the tunnel carries IPv4 only, and %s is not", address)
	}
	return gonet.DialContextTCP(ctx, n.stack, tcpip.FullAddress{
		NIC:  nicID,
		Addr: tcpip.AddrFromSlice(address.AsSlice()),
		Port: port,
	}, ipv4.ProtocolNumber)
}

// resolve turns a name into an address, using the resolvers the gateway named and reaching them
// through the tunnel.
//
// It is deliberately small: one A query, no search domains, no cache. The app looks up one name.
func (n *network) resolve(ctx context.Context, name string) (netip.Addr, error) {
	if address, err := netip.ParseAddr(name); err == nil {
		return address, nil
	}
	if len(n.resolvers) == 0 {
		return netip.Addr{}, errors.New("the gateway named no DNS server, so a name cannot be looked up inside the tunnel")
	}
	question, err := dnsmessage.NewName(dnsName(name))
	if err != nil {
		return netip.Addr{}, err
	}
	query, err := (&dnsmessage.Message{
		Header:    dnsmessage.Header{ID: uint16(time.Now().UnixNano()), RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: question, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET}},
	}).Pack()
	if err != nil {
		return netip.Addr{}, err
	}

	var last error
	for _, resolver := range n.resolvers {
		address, err := n.ask(ctx, resolver, query, question)
		if err == nil {
			return address, nil
		}
		last = err
	}
	return netip.Addr{}, fmt.Errorf("cannot look up %s inside the tunnel: %w", name, last)
}

func (n *network) ask(ctx context.Context, resolver netip.Addr, query []byte, question dnsmessage.Name) (netip.Addr, error) {
	conn, err := gonet.DialUDP(n.stack, nil, &tcpip.FullAddress{
		NIC:  nicID,
		Addr: tcpip.AddrFromSlice(resolver.AsSlice()),
		Port: 53,
	}, ipv4.ProtocolNumber)
	if err != nil {
		return netip.Addr{}, fmt.Errorf("%v", err)
	}
	defer conn.Close()

	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(5 * time.Second)
	}
	_ = conn.SetDeadline(deadline)
	if _, err := conn.Write(query); err != nil {
		return netip.Addr{}, err
	}
	answer := make([]byte, 1500)
	read, err := conn.Read(answer)
	if err != nil {
		return netip.Addr{}, err
	}

	var message dnsmessage.Message
	if err := message.Unpack(answer[:read]); err != nil {
		return netip.Addr{}, err
	}
	for _, record := range message.Answers {
		if a, ok := record.Body.(*dnsmessage.AResource); ok {
			return netip.AddrFrom4(a.A), nil
		}
	}
	return netip.Addr{}, errors.New("no address in the answer")
}

func dnsName(name string) string {
	if len(name) > 0 && name[len(name)-1] == '.' {
		return name
	}
	return name + "."
}
