// Online play, as the page sees it (PLAN 7.2, T6): holds open the link the
// core names in `ui.net`, hands the core every browser arriving, leaving
// and speaking, and sends what the core leaves in its outbox. The core
// decides everything; this file only carries. It is the one page file that
// imports the transport (crates/core/tests/online_fence.rs).
//
// The transport and its settings load only when the core first names a
// link, which it does only after a player hosts or joins: loading and
// idling the page reads neither.
let transport = null;
const loadTransport = () => {
  if (!transport) transport = import("./net/rtc.js?v=0983a1c59169");
  return transport;
};

export function makeOnline(game, redraw) {
  let link = null;
  let key = "";
  let panel = null;

  function report(name, value) {
    game.act(name, value);
    redraw();
  }

  // Everything the core has left to send, in order.
  function pump() {
    if (!link) return;
    for (const [id, text] of JSON.parse(game.net_outbox())) link.send(id, text);
  }

  // The link the core names, opened or closed to match. A leaving's bye is
  // sent before its link closes.
  function hold(net) {
    const want = net ? JSON.stringify(net) : "";
    if (want === key) return;
    pump();
    if (link) link.close();
    link = null;
    panel = null;
    key = want;
    if (!net) return;
    loadTransport().then((rtc) => {
      if (key !== want) return;
      link = open(rtc, net);
      redraw();
    }, () => report("net_error", "online.no_bundle"));
  }

  function open(rtc, net) {
    return rtc.open({
      mode: net.via,
      room: net.room,
      onPeer: (id) => report("net_peer", String(id)),
      onLeft: (id) => report("net_left", String(id)),
      onMessage: (id, text) => {
        game.act("net_message", String(id) + "|" + text);
        // in the lobby a message may begin the match: show it
        if (document.body.dataset.screen === "online") redraw();
      },
      onError: (k) => report("net_error", k),
    });
  }

  // Pasted codes: the host's invitation out and the reply in, or the
  // joiner's invitation in and the reply out. Built once a link, so a
  // redraw of the card keeps what was typed.
  function pastePanel(p) {
    if (panel) return panel;
    const make = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text) n.textContent = text;
      return n;
    };
    const box = (label, readOnly, role) => {
      const wrap = make("label", "paste-box");
      wrap.append(make("span", "paste-label", label));
      const area = make("textarea", "paste-code");
      area.readOnly = readOnly;
      area.spellcheck = false;
      area.dataset.role = role;
      wrap.append(area);
      return [wrap, area];
    };
    const copyButton = (area) => {
      const b = make("button", "", p.copy);
      b.addEventListener("click", () => {
        area.select();
        if (navigator.clipboard) navigator.clipboard.writeText(area.value).catch(() => {});
      });
      return b;
    };
    const message = make("p", "paste-message", "");
    const refuse = () => {
      message.textContent = p.bad;
    };
    panel = make("div", "paste");
    panel.append(make("p", "line", p.note));
    const opened = link;
    if (p.host) {
      const [outWrap, out] = box(p.invite, true, "invite-out");
      const [inWrap, back] = box(p.reply, false, "reply-in");
      const connect = make("button", "main", p.accept);
      connect.dataset.role = "accept";
      connect.addEventListener("click", () => {
        message.textContent = "";
        if (opened === link) link.accept(back.value).catch(refuse);
      });
      panel.append(outWrap, copyButton(out), inWrap, connect, message);
      link.invitation().then((code) => {
        out.value = code;
        // the online check waits on this: a selector works in every engine
        document.body.dataset.offer = "ready";
      });
    } else {
      const [inWrap, invite] = box(p.invite, false, "invite-in");
      const [outWrap, out] = box(p.reply, true, "reply-out");
      const make_reply = make("button", "main", p.make_reply);
      make_reply.dataset.role = "make-reply";
      make_reply.addEventListener("click", () => {
        message.textContent = "";
        if (opened !== link) return;
        link.reply(invite.value).then((code) => {
          out.value = code;
          document.body.dataset.answer = "ready";
        }, refuse);
      });
      panel.append(inWrap, make_reply, message, outWrap, copyButton(out));
    }
    return panel;
  }

  return {
    // Called with every ui the page draws.
    sync(ui) {
      hold(ui.net || null);
    },
    pump,
    // The pasted-code panel for the card, if the core asks for one.
    paste(ui) {
      return ui.paste && link ? pastePanel(ui.paste) : null;
    },
  };
}
