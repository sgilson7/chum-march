// The transport: browsers linked by one reliable channel each, and no
// server of ours. It connects and carries text; it decides nothing about
// the match (crates/core/src/game/netplay.rs does).
//
// Ported from Raiders of the Lost Mart's web/net/rtc.js (Sam's, MIT), which
// is Vagrancy's web/rtc.js, itself ported from Floodline's web/quad_rtc.js.
// What changed for Chum March (PLAN 7.2, T6):
//
//   * by room code every browser links with every other, as the core's
//     rollback session is a mesh; Raiders' links were a star around the
//     host, and its joiners hung up on each other;
//   * frames are text whose first character says what each is (the online
//     kit's design), so the file holds no byte values; every timing and id
//     comes from config.js, and the page scan holds this file to the rest;
//   * errors are the core's `online.*` keys.
//
// Two introductions reach the same object, one RTCPeerConnection with one
// negotiated, ordered data channel per other browser:
//
//   * a room code: Trystero, over the public Nostr relays in config.js,
//     introduces the browsers in the room the core names;
//   * pasted codes: the host's invitation and the joiner's reply carry the
//     whole handshake, compressed, and no relay is involved (two browsers).
//
// Everything above this file sees `onPeer`, `onLeft`, `onMessage`,
// `onError`, `send` and `close`.

import { CONFIG, iceServers } from "./config.js?v=0983a1c59169";

// A hello says the sender's end of the channel exists; an acknowledgement
// says the sender has heard the other's hello; data is the game's.
const HELLO = "H";
const ACK = "A";
const DATA = "D";

export function open({ mode, room, onPeer, onLeft, onMessage, onError }) {
  const s = { closed: false, trystero: null, pending: null, nextId: 1, nextCode: 1 };

  // A peer is the other browser, whatever connections come and go under
  // it. Trystero may replace a connection to the same browser; Vagrancy's
  // first transport treated the new one as a stranger. A peer keeps one id,
  // its current link is swapped in place, and what cannot be sent yet
  // waits in its queue.
  const peers = new Map(); // key -> { id, key, link, queue, reported, left }
  const byId = new Map();
  function peerFor(key) {
    if (!peers.has(key)) {
      const peer = { id: s.nextId++, key, link: null, queue: [], reported: false, left: false };
      peers.set(key, peer);
      byId.set(peer.id, peer);
    }
    return peers.get(key);
  }

  function ready(link) {
    return link && !link.gone && link.ready && link.ch.readyState === "open";
  }

  function flush(peer) {
    while (peer.queue.length && ready(peer.link)) {
      try {
        peer.link.ch.send(DATA + peer.queue[0]);
      } catch (e) {
        return;
      }
      peer.queue.shift();
    }
  }

  function attach(pc, mine, key) {
    const peer = peerFor(key);
    const link = { pc, mine, ch: null, ready: false, acked: false, gone: false, peer, timer: null, early: [] };
    const ch = pc.createDataChannel("chum", { negotiated: true, id: CONFIG.channelId, ordered: true });
    link.ch = ch;
    // A message that reaches a negotiated channel before the other side
    // has made its end is lost, and the two sides make theirs at different
    // moments. So the hello repeats until the other side acknowledges it,
    // and data waits until the other side's hello has arrived (Vagrancy).
    const sayHello = () => {
      if (link.gone || link.acked || ch.readyState !== "open") return;
      try {
        ch.send(HELLO);
      } catch (e) {
        /* closing */
      }
    };
    ch.onopen = () => {
      sayHello();
      link.timer = setInterval(sayHello, CONFIG.helloRepeatMs);
    };
    ch.onmessage = (e) => {
      const text = String(e.data);
      const kind = text.charAt(0);
      if (kind === ACK) {
        link.acked = true;
        clearInterval(link.timer);
        return;
      }
      if (kind === HELLO) {
        try {
          ch.send(ACK);
        } catch (err) {
          /* closing */
        }
        if (link.ready) return; // a repeat
        link.ready = true;
        if (peer.link && peer.link !== link) hangUp(peer.link);
        peer.link = link;
        flush(peer);
        if (!peer.reported) {
          peer.reported = true;
          onPeer(peer.id);
        }
        // data that beat this side's copy of the hello is delivered now
        for (const body of link.early.splice(0)) onMessage(peer.id, body);
        return;
      }
      if (kind === DATA) {
        const body = text.slice(1);
        if (link.ready) onMessage(peer.id, body);
        else link.early.push(body);
      }
    };
    const lost = () => {
      if (link.gone) return;
      link.gone = true;
      clearInterval(link.timer);
      if (peer.link === link) peer.link = null;
      // By pasted code there is no relay to say a peer left; a closed link
      // is the leaving. By room code, Trystero says so, and a closed link
      // may be a connection being replaced.
      if (mode === "code" || link.mine) leave(peer);
    };
    ch.onclose = lost;
    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") lost();
    });
    return link;
  }

  function leave(peer) {
    if (peer.reported && !peer.left) {
      peer.left = true;
      onLeft(peer.id);
    }
  }

  function hangUp(link) {
    link.gone = true;
    clearInterval(link.timer);
    try {
      link.ch.close();
      if (link.mine) link.pc.close();
    } catch (e) {
      /* already closing */
    }
  }

  // ---- a room code, through Trystero ------------------------------------

  async function startRoom() {
    let lib;
    try {
      lib = await import(new URL(CONFIG.bundle, import.meta.url).href);
    } catch (e) {
      console.warn("the signalling bundle did not load", e);
      onError("online.no_bundle");
      return;
    }
    if (s.closed) return;
    let r;
    try {
      const config = {
        appId: CONFIG.appId,
        password: CONFIG.password,
        rtcConfig: { iceServers: iceServers() },
        relayConfig: { urls: CONFIG.relays },
      };
      r = lib.joinRoom(config, room, {
        onJoinError: (d) => {
          // a failed attempt to reach a browser already linked is Trystero
          // retrying under a working link, not the end of it
          const known = d && d.peerId && peers.get(d.peerId);
          if (known && known.reported && !known.left) {
            console.warn("a connection attempt failed under a working link", d);
            return;
          }
          onError(d && d.peerId ? "online.no_path" : "online.no_relay");
        },
      });
    } catch (e) {
      console.warn(e);
      onError("online.no_relay");
      return;
    }
    s.trystero = r;
    // A peer is keyed by Trystero's id for it, so a replaced connection to
    // the same browser is the same peer.
    r.onPeerJoin = (pid) => {
      const pc = r.getPeers()[pid];
      if (pc) attach(pc, false, pid);
    };
    r.onPeerLeave = (pid) => {
      const peer = peers.get(pid);
      if (peer) leave(peer);
    };
    setTimeout(() => {
      if (s.closed || [...peers.values()].some((p) => p.reported)) return;
      let answered = false;
      try {
        const sockets = lib.getRelaySockets();
        for (const k in sockets) if (sockets[k] && sockets[k].readyState === sockets[k].OPEN) answered = true;
      } catch (e) {
        /* the strategy may not expose them */
      }
      if (!answered) onError("online.no_relay");
    }, CONFIG.relayTimeoutMs);
  }

  // ---- pasted codes -----------------------------------------------------

  function gathered(pc) {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      pc.addEventListener("icegatheringstatechange", () => {
        if (pc.iceGatheringState === "complete") finish();
      });
      setTimeout(finish, CONFIG.gatherTimeoutMs);
    });
  }

  async function invitation() {
    const pc = new RTCPeerConnection({ iceServers: iceServers() });
    s.pending = attach(pc, true, "code-" + s.nextCode++);
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    return pack(INVITE, pc.localDescription.sdp);
  }

  async function reply(code) {
    const sdp = await unpack(INVITE, code);
    const pc = new RTCPeerConnection({ iceServers: iceServers() });
    s.pending = attach(pc, true, "code");
    await pc.setRemoteDescription({ type: "offer", sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    return pack(REPLY, pc.localDescription.sdp);
  }

  async function accept(code) {
    const sdp = await unpack(REPLY, code);
    await s.pending.pc.setRemoteDescription({ type: "answer", sdp });
  }

  if (mode === "room") startRoom();

  return {
    // Host: the invitation to send. Joiner: given an invitation, the reply.
    invitation,
    reply,
    // Host: the joiner's reply.
    accept,
    // Never drops: what cannot go now waits for the peer's open link.
    send(id, text) {
      const peer = byId.get(id);
      if (!peer) return false;
      peer.queue.push(text);
      flush(peer);
      return true;
    },
    close() {
      s.closed = true;
      if (s.trystero) {
        try {
          s.trystero.leave();
        } catch (e) {
          /* gone */
        }
      }
      peers.forEach((p) => p.link && hangUp(p.link));
      peers.clear();
      byId.clear();
    },
  };
}

// ---- the code: a data-channel SDP is nearly all boilerplate ---------------
//
// Only a handful of lines say anything the other end cannot infer, so the
// code carries those and `grow` rebuilds a valid description around them
// (Floodline's quad_rtc.js `shrink`/`grow`).

const KEEP = [
  ["a=ice-ufrag:", "u"],
  ["a=ice-pwd:", "p"],
  ["a=fingerprint:", "f"],
  ["a=setup:", "s"],
  ["a=mid:", "m"],
  ["a=sctp-port:", "P"],
  ["a=max-message-size:", "M"],
];
const CANDIDATE = "a=candidate:";

function shrink(sdp) {
  const keep = [];
  for (const l of sdp.split(/\r\n|\n/)) {
    for (const [prefix, k] of KEEP) if (l.startsWith(prefix)) keep.push(k + l.slice(prefix.length));
    if (l.startsWith(CANDIDATE) && / (udp|UDP) /.test(l)) keep.push("c" + l.slice(CANDIDATE.length));
  }
  return keep.join("\n");
}

function grow(min) {
  const v = { u: "", p: "", f: "", s: "actpass", m: "0", P: "5000", M: "262144" };
  const cands = [];
  for (const line of min.split("\n")) {
    const k = line.charAt(0);
    const rest = line.slice(1);
    if (k === "c") cands.push(CANDIDATE + rest);
    else if (k in v) v[k] = rest;
  }
  return [
    "v=0",
    "o=- 0 0 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE " + v.m,
    "a=msid-semantic: WMS",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    ...cands,
    "a=ice-ufrag:" + v.u,
    "a=ice-pwd:" + v.p,
    "a=ice-options:trickle",
    "a=fingerprint:" + v.f,
    "a=setup:" + v.s,
    "a=mid:" + v.m,
    "a=sctp-port:" + v.P,
    "a=max-message-size:" + v.M,
    "",
  ].join("\r\n");
}

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function unb64url(text) {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
async function through(stream, bytes) {
  const w = stream.writable.getWriter();
  w.write(bytes);
  w.close();
  return new Uint8Array(await new Response(stream.readable).arrayBuffer());
}

// "O" for an invitation, "A" for a reply, outside the compressed part, so a
// code pasted into the wrong box is refused.
const INVITE = "O";
const REPLY = "A";

async function pack(kind, sdp) {
  return kind + b64url(await through(new CompressionStream("deflate-raw"), new TextEncoder().encode(shrink(sdp))));
}

export class BadCode extends Error {}

async function unpack(kind, code) {
  const text = (code || "").replace(/\s+/g, "");
  if (text.charAt(0) !== kind) throw new BadCode("wrong kind");
  try {
    return grow(new TextDecoder().decode(await through(new DecompressionStream("deflate-raw"), unb64url(text.slice(1)))));
  } catch (e) {
    throw new BadCode(String(e));
  }
}
