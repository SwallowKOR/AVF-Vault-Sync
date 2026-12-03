// Package rtc serves the same signed RPC handler over a local WebRTC Direct stream.
package rtc

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"

	libp2p "github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/protocol"
	webrtc "github.com/libp2p/go-libp2p/p2p/transport/webrtc"
	ma "github.com/multiformats/go-multiaddr"
)

const protocolID protocol.ID = "/avf-vault-sync/rpc/1.0.0"
const consoleProtocol protocol.ID = "/avf-vault-sync/console/1.0.0"
const requestTimeout = 45 * time.Second
const maxRequest = 16 << 20

type Listener struct {
	host host.Host
}

// Listen reuses the peer key. go-libp2p derives the DTLS certificate from this
// key, so both pins in a saved address survive a server restart.
func Listen(dataDir, listenAddr string, handler http.Handler) (*Listener, error) {
	addr, err := ma.NewMultiaddr(listenAddr)
	if err != nil {
		return nil, err
	}
	protocols := addr.Protocols()
	if len(protocols) != 3 || (protocols[0].Code != ma.P_IP4 && protocols[0].Code != ma.P_IP6) ||
		protocols[1].Code != ma.P_UDP || protocols[2].Code != ma.P_WEBRTC_DIRECT {
		return nil, errors.New("expected /ip4/<ip>/udp/<port>/webrtc-direct or its IPv6 equivalent")
	}
	key, err := loadIdentity(dataDir)
	if err != nil {
		return nil, err
	}
	h, err := libp2p.New(libp2p.Identity(key), libp2p.NoTransports, libp2p.Transport(webrtc.New),
		libp2p.ListenAddrs(addr), libp2p.DisableRelay(), libp2p.ForceReachabilityPrivate(),
		libp2p.DisableIdentifyAddressDiscovery())
	if err != nil {
		return nil, err
	}
	for id, endpoint := range map[protocol.ID]string{protocolID: "/rpc", consoleProtocol: "/console/session"} {
		h.SetStreamHandler(id, func(stream network.Stream) {
			if err := serveStream(stream, handler, endpoint); err != nil {
				_ = stream.Reset()
				return
			}
			_ = stream.Close()
		})
	}
	return &Listener{host: h}, nil
}

func (l *Listener) Addresses() []string {
	var addrs []string
	for _, a := range l.host.Addrs() {
		if _, err := a.ValueForProtocol(ma.P_CERTHASH); err == nil {
			addrs = append(addrs, a.String()+"/p2p/"+l.host.ID().String())
		}
	}
	return addrs
}

func (l *Listener) Close() error { return l.host.Close() }

func loadIdentity(dir string) (crypto.PrivKey, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "webrtc-peer.key")
	raw, err := os.ReadFile(path)
	if err == nil {
		return crypto.UnmarshalPrivateKey(raw)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	key, _, err := crypto.GenerateEd25519Key(rand.Reader)
	if err != nil {
		return nil, err
	}
	raw, err = crypto.MarshalPrivateKey(key)
	if err != nil {
		return nil, err
	}
	// Link only the complete file and never replace an identity if two
	// processes race on first startup.
	tmp, err := os.CreateTemp(dir, ".webrtc-peer-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(raw)
	if err == nil {
		err = tmp.Sync()
	}
	if err = errors.Join(err, tmp.Close()); err != nil {
		return nil, err
	}
	if err := os.Link(tmp.Name(), path); err != nil {
		if errors.Is(err, os.ErrExist) {
			raw, err := os.ReadFile(path)
			if err != nil {
				return nil, err
			}
			return crypto.UnmarshalPrivateKey(raw)
		}
		return nil, fmt.Errorf("install peer identity: %w", err)
	}
	return key, nil
}

// Each protocol maps to one fixed POST endpoint. FIN terminates the request. A
// two-byte, big-endian HTTP status precedes the unmodified response body.
func serveStream(stream network.Stream, handler http.Handler, endpoint string) error {
	deadline := time.Now().Add(requestTimeout)
	if err := stream.SetDeadline(deadline); err != nil {
		return err
	}
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, io.LimitReader(stream, maxRequest+1))
	if err != nil {
		return err
	}
	req.RemoteAddr = stream.Conn().RemoteMultiaddr().String()
	req.Header.Set("Content-Type", "application/json")
	w := &streamWriter{w: stream, header: http.Header{}}
	handler.ServeHTTP(w, req)
	if !w.started {
		w.WriteHeader(http.StatusOK)
	}
	return w.err
}

type streamWriter struct {
	w       io.Writer
	header  http.Header
	started bool
	err     error
}

func (w *streamWriter) Header() http.Header { return w.header }

func (w *streamWriter) WriteHeader(status int) {
	if !w.started {
		w.started = true
		w.err = binary.Write(w.w, binary.BigEndian, uint16(status))
	}
}

func (w *streamWriter) Write(data []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	if w.err != nil {
		return 0, w.err
	}
	n, err := w.w.Write(data)
	w.err = err
	return n, err
}
