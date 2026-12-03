import { webRTCDirect } from "@libp2p/webrtc";
import { multiaddr } from "@multiformats/multiaddr";
import { createLibp2p } from "libp2p";

const maximumRequest = 16 * 1024 * 1024;
const maximumResponse = 32 * 1024 * 1024;

/** A local address can change while these two independently checked pins remain fixed. */
export function directPins(address: string): string {
  const parts = multiaddr(address).getComponents();
  if (parts.length !== 5 || !["ip4", "ip6"].includes(parts[0].name) ||
      parts[1].name !== "udp" || !Number(parts[1].value) ||
      parts[2].name !== "webrtc-direct" || parts[3].name !== "certhash" ||
      parts[4].name !== "p2p" || !parts[3].value || !parts[4].value) {
    throw new Error("Enter the full WebRTC Direct IP address, UDP port, certificate hash and peer ID printed by the server.");
  }
  return parts[3].value + "/p2p/" + parts[4].value;
}

export async function openDirect(address: string, channel: "rpc" | "console" = "rpc") {
  directPins(address);
  const protocol = "/avf-vault-sync/" + channel + "/1.0.0";
  const target = multiaddr(address);
  const node = await createLibp2p({
    addresses: { listen: [] },
    transports: [webRTCDirect({ dialerVersion: 2, rtcConfiguration: { iceServers: [] } })],
    connectionGater: { denyDialMultiaddr: (candidate) => !candidate.equals(target) },
  });
  const encoder = new TextEncoder();
  return {
    async request(request: string): Promise<string> {
      const bytes = encoder.encode(request);
      if (bytes.length > maximumRequest) throw new Error("RPC request is too large");
      const signal = AbortSignal.timeout(45_000);
      const stream = await node.dialProtocol(target, protocol, { signal });
      const onAbort = () => stream.abort(new Error("WebRTC Direct RPC timed out"));
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const chunkSize = 16_384;
        for (let start = 0; start < bytes.length; start += chunkSize) {
          if (!stream.send(bytes.subarray(start, start + chunkSize))) {
            await stream.onDrain({ signal });
          }
        }
        await stream.close({ signal }); // FIN marks the end of the request body.
        const parts: Uint8Array[] = [];
        let total = 0;
        for await (const chunk of stream) {
          total += chunk.byteLength;
          if (total > maximumResponse) throw new Error("RPC response is too large");
          parts.push(chunk.subarray());
        }
        if (total < 2) throw new Error("Incomplete WebRTC Direct RPC response");
        const reply = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          reply.set(part, offset);
          offset += part.length;
        }
        const status = new DataView(reply.buffer).getUint16(0);
        if (status < 100 || status > 599) throw new Error("Invalid RPC response status");
        // Application errors can carry a signed response, too.
        return new TextDecoder("utf-8", { fatal: true }).decode(reply.subarray(2));
      } catch (error) {
        stream.abort(error instanceof Error ? error : new Error("WebRTC Direct request failed"));
        throw error;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    close: () => node.stop(),
  };
}
