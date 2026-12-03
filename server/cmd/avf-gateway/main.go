// avf-gateway carries WebRTC Direct between one phone LAN address and one AVF guest.
// The guest terminates DTLS and verifies signed vault requests. No keys are needed here.
package main

import (
	"encoding/binary"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/netip"
	"os"
	"sync"
	"time"
)

const idleTimeout = 90 * time.Second
const maxPeers = 64

func endpoint(s string) (netip.AddrPort, error) {
	a, err := netip.ParseAddrPort(s)
	if err != nil || !a.Addr().Is4() || !a.Addr().IsPrivate() || a.Port() < 1024 {
		return netip.AddrPort{}, errors.New("use a private IPv4 address and a UDP port from 1024 to 65535")
	}
	return a, nil
}

func bindingRequest(p []byte) bool {
	// An ICE connectivity check starts a flow. DTLS and SCTP follow on that same socket.
	return len(p) >= 20 && binary.BigEndian.Uint16(p[:2]) == 1 &&
		int(binary.BigEndian.Uint16(p[2:4])) == len(p)-20 &&
		binary.BigEndian.Uint32(p[4:8]) == 0x2112a442
}

type relay struct {
	listener *net.UDPConn
	guest    netip.AddrPort
	mu       sync.Mutex
	peers    map[netip.AddrPort]*net.UDPConn
}

func (r *relay) peer(source netip.AddrPort, packet []byte) *net.UDPConn {
	r.mu.Lock()
	defer r.mu.Unlock()
	if upstream := r.peers[source]; upstream != nil {
		return upstream
	}
	if len(r.peers) >= maxPeers || !bindingRequest(packet) {
		return nil
	}
	upstream, err := net.DialUDP("udp4", nil, net.UDPAddrFromAddrPort(r.guest))
	if err != nil {
		return nil
	}
	r.peers[source] = upstream
	go r.replies(source, upstream)
	return upstream
}

func (r *relay) replies(source netip.AddrPort, upstream *net.UDPConn) {
	defer func() {
		r.mu.Lock()
		delete(r.peers, source)
		upstream.Close()
		r.mu.Unlock()
	}()
	buf := make([]byte, 65535)
	for {
		n, err := upstream.Read(buf)
		if err != nil {
			return
		}
		if _, err := r.listener.WriteToUDPAddrPort(buf[:n], source); err != nil {
			return
		}
	}
}

func (r *relay) run() error {
	defer func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, c := range r.peers {
			c.Close()
		}
	}()
	buf := make([]byte, 65535)
	for {
		n, source, err := r.listener.ReadFromUDPAddrPort(buf)
		if err != nil {
			return err
		}
		if !source.Addr().IsPrivate() || source == r.guest {
			continue
		}
		if upstream := r.peer(source, buf[:n]); upstream != nil {
			upstream.SetReadDeadline(time.Now().Add(idleTimeout))
			if _, err := upstream.Write(buf[:n]); err != nil {
				upstream.Close()
			}
		}
	}
}

func run() error {
	listen := flag.String("listen", "", "phone's private Wi-Fi or hotspot IPv4 address and UDP port")
	guest := flag.String("guest", "", "Debian guest's private IPv4 address and WebRTC Direct UDP port")
	flag.Parse()
	local, err := endpoint(*listen)
	if err != nil {
		return fmt.Errorf("-listen: %w", err)
	}
	remote, err := endpoint(*guest)
	if err != nil {
		return fmt.Errorf("-guest: %w", err)
	}
	if local.Addr() == remote.Addr() || flag.NArg() != 0 {
		return errors.New("specify separate phone and guest addresses with -listen and -guest")
	}
	conn, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(local))
	if err != nil {
		return err
	}
	defer conn.Close()
	fmt.Println("WebRTC gateway listening on", local, "for guest", remote)
	return (&relay{listener: conn, guest: remote, peers: make(map[netip.AddrPort]*net.UDPConn)}).run()
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
