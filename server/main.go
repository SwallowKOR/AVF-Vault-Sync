package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"avfsync/rtc"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: avfsync serve|owner|recover-owner|identity [flags]")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	dbPath := flags.String("db", "avfsync.db", "path to private SQLite database")
	var vault, device, oldDevice, listen, direct, pairVault, gateway string
	switch args[0] {
	case "owner", "recover-owner":
		flags.StringVar(&vault, "vault", "", "vault identifier")
		flags.StringVar(&device, "device", "", "verified device public key (base64url)")
		if args[0] == "recover-owner" {
			flags.StringVar(&oldDevice, "old-device", "", "expected current owner public key")
		}
	case "serve":
		flags.StringVar(&listen, "listen", "127.0.0.1:7878", "HTTP bind address, empty to disable")
		flags.StringVar(&direct, "rtc", "", "WebRTC Direct listen multiaddress")
		flags.StringVar(&gateway, "gateway", "", "optional private Android gateway IPv4:UDP port advertised to clients")
		flags.StringVar(&pairVault, "pair-vault", "", "show a ten-minute first-owner code in the foreground terminal for this vault")
	case "identity":
	default:
		return errors.New("unknown command")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional argument")
	}
	if pairVault != "" && (direct == "" || !validID.MatchString(pairVault)) {
		return errors.New("-pair-vault requires a valid vault ID and -rtc")
	}
	var external netip.AddrPort
	if gateway != "" {
		var err error
		external, err = netip.ParseAddrPort(gateway)
		if err != nil || !external.Addr().Is4() || !external.Addr().IsPrivate() || external.Port() < 1024 || direct == "" {
			return errors.New("-gateway requires -rtc and a private IPv4 address with a UDP port from 1024 to 65535")
		}
	}
	s, err := openService(*dbPath)
	if err != nil {
		return err
	}
	defer s.db.Close()
	switch args[0] {
	case "owner":
		return s.bootstrap(vault, device)
	case "recover-owner":
		return s.recoverOwner(vault, oldDevice, device)
	case "identity":
		fmt.Println(s.serverKey)
		return nil
	}
	if listen == "" && direct == "" {
		return errors.New("specify an HTTP or WebRTC listen address")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var httpListener net.Listener
	if listen != "" {
		httpListener, err = net.Listen("tcp", listen)
		if err != nil {
			return err
		}
		defer httpListener.Close()
	}
	if direct != "" {
		path, err := filepath.Abs(*dbPath)
		if err != nil {
			return err
		}
		rt, err := rtc.Listen(path+".rtc", direct, http.HandlerFunc(s.serveDirect))
		if err != nil {
			return err
		}
		defer rt.Close()
		addresses := rt.Addresses()
		if external.IsValid() {
			for i, address := range addresses {
				_, pins, ok := strings.Cut(address, "/webrtc-direct/")
				if !ok {
					return errors.New("missing WebRTC pins for advertised gateway")
				}
				addresses[i] = "/ip4/" + external.Addr().String() + "/udp/" + strconv.Itoa(int(external.Port())) + "/webrtc-direct/" + pins
			}
		}
		for _, addr := range addresses {
			fmt.Println("webrtc=" + addr)
		}
		if pairVault != "" {
			if len(addresses) == 0 {
				return errors.New("no pinned WebRTC Direct address for owner pairing")
			}
			terminal, err := pairingTerminal()
			if err != nil {
				return err
			}
			defer terminal.Close()
			code, err := s.issueOwnerCode(pairVault, addresses[0])
			if err != nil {
				return err
			}
			if code != "" {
				_, err = fmt.Fprintf(terminal, "First owner of vault %s: paste this private setup code into Obsidian within 10 minutes.\n%s\n", pairVault, code)
				if err != nil {
					return errors.New("could not display the first-owner setup code in the terminal")
				}
			}
		}
	}
	fmt.Println("serverKey=" + s.serverKey)
	if httpListener == nil {
		<-ctx.Done()
		return nil
	}
	fmt.Println("http=http://" + httpListener.Addr().String())
	server := http.Server{Handler: webHandler(s), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	done := make(chan error, 1)
	go func() { done <- server.Serve(httpListener) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	}
}
