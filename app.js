// The page: it reports raw input to the core, runs the core's frames, draws
// what the core returns, and plays the sounds and rumbles the core lists.
// Which key or button does what, when a prompt shows, where the camera sits:
// all of that is the core's (CLAUDE.md rules 2-4). Pointer lock and the
// `?pointer=free` fallback are after Builder's realtime kit (input.js).
import init, { Game, numbers, mesh, noise, unit } from "./pkg/tool_shim.js?v=0983a1c59169";
import { makeRenderer } from "./gl.js?v=0983a1c59169";
import { makeAudio } from "./audio.js?v=0983a1c59169";
import * as store from "./save/store.js?v=0983a1c59169";
import { makeOnline } from "./online.js?v=0983a1c59169";

const el = (id) => document.getElementById(id);
const make = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};
const text = async (path) => (await fetch(path)).text();
const json = async (path) => JSON.parse(await text(path));

let game = null;
// T6: online play's link, held to what the core names
let online = null;
let renderer = null;
let audio = null;
// T17: the background track, an <audio> element the core turns on and off
let music = null;
let heard = false;
let comboSerial = 0;
let musicTracks = [];
let musicAt = 0;
let N = null;
let Q = 0;
let haptics = {};
let display = {};
let sceneryVersion = -1;
let lastUi = 0;
let engaged = false;
let screen = "";
// T41: the save the core writes, kept by save/store.js when it changes
let saveSerial = 0;
let refusedKept = false;
let lastTalk = "";
const free = new URLSearchParams(location.search).get("pointer") === "free";

// ---------------------------------------------------------------- input

function canvasLocked() {
  return document.pointerLockElement === el("view");
}

function engage() {
  engaged = true;
  if (free || !el("view").requestPointerLock) return;
  try {
    const asked = el("view").requestPointerLock({ unadjustedMovement: true });
    if (asked && asked.catch) asked.catch(() => el("view").requestPointerLock());
  } catch (e) {
    engaged = true;
  }
}

function playing() {
  return screen === "fight" || screen === "sandbox" || screen === "cutscene";
}

function listen() {
  const keyEvent = (down) => (e) => {
    if (e.repeat) return;
    // T6: letters typed into a box (a room code, a pasted code) are not play
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (playing() && (e.code === "Tab" || e.code === "Space")) e.preventDefault();
    game.key(e.code, down);
    if (down && e.code === "Escape" && playing()) {
      game.act("pause", "");
      drawUi(true);
    }
  };
  window.addEventListener("keydown", keyEvent(true));
  window.addEventListener("keyup", keyEvent(false));
  window.addEventListener("blur", () => game.act("pause", ""));
  const view = el("view");
  view.addEventListener("mousedown", (e) => {
    if (!playing()) return;
    if (!canvasLocked() && !free) engage();
    game.key(`Mouse${e.button}`, true);
    e.preventDefault();
  });
  window.addEventListener("mouseup", (e) => game.key(`Mouse${e.button}`, false));
  view.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("mousemove", (e) => {
    if (canvasLocked() || (free && engaged && playing())) game.mouse(e.movementX || 0, e.movementY || 0);
  });
  window.addEventListener("resize", resize);
}

// T58: every controller the browser reports, polled each frame (no
// `gamepadconnected` wait, so a scripted pad in the browser check takes the
// same path). The core picks the one it reads (the paired one, or the first
// with the standard layout); the page rumbles the slot the core names.
function pollPad() {
  const all = navigator.getGamepads ? Array.from(navigator.getGamepads()).filter(Boolean) : [];
  game.pads(
    Uint32Array.from(all, (p) => p.index),
    all.map((p) => p.id),
    Uint8Array.from(all, (p) => (p.mapping === "standard" ? 1 : 0)),
    Uint8Array.from(all.flatMap((p) => Array.from(p.buttons, (b) => (b.pressed ? 1 : 0)))),
    Uint32Array.from(all, (p) => p.buttons.length),
    Float32Array.from(all.flatMap((p) => Array.from(p.axes))),
    Uint32Array.from(all, (p) => p.axes.length),
  );
  const slot = game.pad_slot();
  return all.find((p) => p.index === slot) || null;
}

let pad = null;
let lastFocus = "";
let lastStory = "";
let lastJournal = "";
let lastPop = "";
let lastSelect = "";

function rumble(name) {
  const h = haptics[name];
  const act = pad && pad.vibrationActuator;
  if (!h || !act || !act.playEffect) return;
  act.playEffect("dual-rumble", { startDelay: 0, duration: h.duration, strongMagnitude: h.strong, weakMagnitude: h.weak }).catch(() => {});
}

// ---------------------------------------------------------------- the view

function resize() {
  const view = el("view");
  const dpr = window.devicePixelRatio || 1;
  const scale = (display.slow ? display.software_scale : 1) * (dpr > display.most_dpr ? display.most_dpr : dpr);
  const w = view.clientWidth * scale;
  const h = view.clientHeight * scale;
  renderer.resize(w - (w % 1), h - (h % 1));
  game.act("resize", `${w - (w % 1)}x${h - (h % 1)}`);
}

function meter(label, pct, cls) {
  const box = make("div", `meter ${cls}`);
  box.append(make("span", "meter-label", label));
  const bar = make("span", "meter-bar");
  const fill = make("span", "meter-fill");
  fill.style.width = `${pct}%`;
  bar.append(fill);
  box.append(bar);
  return box;
}

function drawUi(force) {
  const ui = JSON.parse(game.ui());
  // T6: the link the core names stays open; none named, none open
  online.sync(ui);
  const changed = ui.screen !== screen;
  screen = ui.screen;
  document.body.dataset.screen = ui.screen;
  document.body.dataset.device = ui.device;
  if (changed && !playing() && canvasLocked()) document.exitPointerLock();
  const card = el("card");
  const cardShown = ["title", "won", "lost", "paused", "cutscene", "online"].includes(ui.screen);
  card.hidden = !cardShown;
  // T29: a pad moving the focus redraws the card
  const focusKey = JSON.stringify((ui.buttons || []).map((b) => b.focus));
  const refocused = focusKey !== lastFocus;
  lastFocus = focusKey;
  if (cardShown && (changed || force || refocused || ui.screen === "cutscene")) {
    const parts = [];
    if (ui.screen === "title" || ui.screen === "menu") parts.push(make("h1", "game-title", ui.title));
    if (ui.heading) parts.push(make("h2", "heading", ui.heading));
    // T90: a story fight's version, on its briefing
    if (ui.path) parts.push(pathLine(ui.path));
    (ui.lines || []).forEach((l) => parts.push(make("p", "line", l)));
    // T6: a room code to type, and the pasted codes' panel
    if (ui.field) parts.push(codeField(ui.field));
    const paste = online.paste(ui);
    if (paste) parts.push(paste);
    const buttons = make("div", "buttons");
    (ui.buttons || []).forEach((b) => buttons.append(button(b)));
    if (ui.buttons) parts.push(buttons);
    if (ui.skip) {
      parts.push(make("p", "skip-note", ui.skip.next));
      const skip = meter(ui.skip.label, ui.skip.pct, "skip");
      parts.push(skip);
    }
    card.replaceChildren(...parts);
  }
  if (ui.music) drawMusic(ui.music);
  drawCombo(ui.hud && ui.hud.combo);
  const story = el("story");
  story.hidden = !ui.story;
  // T29: a pad picking a fight redraws the menu
  // T53: and a pad moving through the hero picker
  const storyKey = ui.story ? `${ui.story.brief.title}|${ui.story.pad}|${JSON.stringify(ui.story.hero)}|${JSON.stringify(ui.story.levels)}` : "";
  const repicked = storyKey !== lastStory;
  lastStory = storyKey;
  if (ui.story && (changed || force || repicked)) {
    drawStory(ui.story, ui.title);
    const picked = document.querySelector('.story-list button[data-picked="true"]');
    if (repicked && picked) picked.scrollIntoView({ block: "nearest" });
  }
  // a pad's first press leaves the title without a click; sound may still
  // wait for one, as browsers ask
  if (changed && audio) audio.unlock();
  // T36: a finisher's black bars; the HUD steps aside while it plays
  document.body.classList.toggle("cinema", Boolean(ui.cinema));
  const finish = el("finish");
  const spare = ui.hud && ui.hud.spare;
  finish.hidden = !(ui.hud && (ui.hud.finish || spare));
  finish.textContent = (ui.hud && ui.hud.finish) || (spare && spare.label) || "";
  finish.classList.toggle("spare", Boolean(spare));
  // T68: the throws locked out on the body held
  const locked = el("locked");
  locked.hidden = !(ui.hud && ui.hud.locked);
  locked.textContent = (ui.hud && ui.hud.locked) || "";
  // T6: online, the link's state or this player's seat
  const net = el("net");
  net.hidden = !(ui.hud && ui.hud.net);
  net.textContent = (ui.hud && ui.hud.net) || "";
  // T60: which wave of how many
  const wave = el("wave");
  wave.hidden = !(ui.hud && ui.hud.wave);
  wave.textContent = (ui.hud && ui.hud.wave) || "";
  if (spare) finish.style.setProperty("--spare", `${spare.pct}%`);
  keepSave(ui.save);
  // T41: the talk screen, the ending and the story menu
  // T47: a cutscene's drawn shot, moved by the camera the core sends
  const cut = el("cutscene");
  // T74: a cutscene between a choice and the next fight draws its still
  // the same way
  const shown = ui.ending || ui.bridge;
  const shot = shown && shown.shot;
  cut.hidden = !shot;
  if (shot) {
    const img = cut.querySelector("img");
    if (img.getAttribute("src") !== shot.picture) img.src = shot.picture;
    cut.style.setProperty("--x", shot.x);
    cut.style.setProperty("--y", shot.y);
    cut.style.setProperty("--s", shot.scale);
  }
  const talk = el("talk");
  const scene = ui.talk || shown;
  talk.hidden = !scene;
  const talkKey = scene ? JSON.stringify(scene) : "";
  if (scene && (talkKey !== lastTalk || force)) drawTalk(scene, Boolean(shown));
  lastTalk = talkKey;
  const journal = el("journal");
  journal.hidden = !ui.journal;
  // T53: a pad moving through the story menu redraws it
  const journalKey = ui.journal ? JSON.stringify(ui.journal) : "";
  if (ui.journal && (changed || force || journalKey !== lastJournal)) drawJournal(ui.journal);
  lastJournal = journalKey;
  drawStatPop(ui.stat_pop);
  // T57: the Moves screen, from the pause card
  const moves = el("moves");
  moves.hidden = !ui.moves;
  if (ui.moves) drawMoves(ui.moves);
  else if (movesVideo && movesVideo.getAttribute("src")) {
    // leaving Moves stops the video and its download; it loads again on return
    movesVideo.pause();
    movesVideo.removeAttribute("src");
    movesVideo.load();
    lastMoves = "";
  }
  // T83: Hero select, over the turning hero the core draws
  const select = el("select");
  select.hidden = !ui.select;
  const selectKey = ui.select ? JSON.stringify(ui.select) : "";
  if (ui.select && (changed || force || selectKey !== lastSelect)) drawSelect(ui.select);
  lastSelect = selectKey;
  // T58: the Controllers screen, from the title or the pause card; it
  // redraws when a controller shows up, goes, or is paired
  const controllers = el("controllers");
  controllers.hidden = !ui.controllers;
  const padsKey = ui.controllers ? JSON.stringify(ui.controllers) : "";
  if (ui.controllers && (changed || force || padsKey !== lastPads)) drawControllers(ui.controllers);
  lastPads = padsKey;
  const hud = el("hud");
  hud.hidden = !ui.hud;
  if (ui.hud) {
    const items = [meter(ui.hud.health_label, ui.hud.health, "health"), meter(ui.hud.stamina_label, ui.hud.stamina, "stamina")];
    if (ui.hud.lock) items.push(make("span", "lock", `◎ ${ui.hud.lock_label}`));
    // PLAN 3.9: the missiles left, and the charge while one is held
    if (ui.hud.missiles) items.push(make("span", "missiles", ui.hud.missiles));
    if (ui.hud.charge !== undefined) items.push(meter(ui.hud.charge_label, ui.hud.charge, "charge"));
    hud.replaceChildren(...items);
  }
  // the style meter keeps its elements, so its fill eases and its pop
  // plays once per rank change
  const style = el("style");
  const s = ui.hud && ui.hud.style;
  style.hidden = !s;
  if (s) {
    style.dataset.rank = s.rank;
    style.classList.toggle("rose", s.rose);
    style.classList.toggle("fell", s.fell);
    style.querySelector(".style-label").textContent = s.label;
    style.querySelector(".style-rank").textContent = s.rank;
    style.querySelector(".style-word").textContent = s.word;
    style.querySelector(".style-fill").style.width = `${s.fill}%`;
  }
  // T12: the locked target's bar keeps its elements, so its fill eases
  const target = el("target");
  const t = ui.hud && ui.hud.target;
  target.hidden = !t;
  if (t) {
    target.querySelector(".target-name").textContent = t.name;
    target.querySelector(".target-fill").style.width = `${t.health}%`;
    const guard = target.querySelector(".target-guard");
    guard.hidden = !t.guarded;
    target.classList.toggle("broken", t.broken);
    target.querySelector(".target-guard-label").textContent = t.guard_label;
    target.querySelector(".target-guard-fill").style.width = `${t.guard}%`;
    // T21: the relaunch timer, shown only while it runs
    const lift = target.querySelector(".target-lift");
    lift.hidden = !(t.lift > 0);
    target.querySelector(".target-lift-label").textContent = t.lift_label;
    target.querySelector(".target-lift-fill").style.width = `${t.lift}%`;
    // T33: what the target's stance reflects
    const stance = target.querySelector(".target-stance");
    stance.hidden = !t.stance;
    stance.textContent = t.stance || "";
  }
  const tools = el("tools");
  tools.hidden = !(ui.screen === "sandbox" && ui.buttons);
  if (!tools.hidden && (changed || force)) {
    tools.replaceChildren(
      ...ui.buttons.map((b) => {
        const button = make("button", "", b.label);
        button.dataset.act = b.act;
        button.dataset.value = b.value;
        button.addEventListener("click", () => press(b.act, b.value));
        return button;
      }),
    );
  }
  const prompt = el("prompt");
  prompt.hidden = !ui.prompt;
  document.body.dataset.prompt = ui.prompt ? ui.prompt.action : "";
  if (ui.prompt) {
    const kids = [make("span", "prompt-button", ui.prompt.button), make("span", "prompt-label", ui.prompt.label)];
    if (ui.prompt.hint) kids.push(make("span", "prompt-hint", ui.prompt.hint));
    prompt.classList.toggle("paused", ui.prompt.paused);
    prompt.replaceChildren(...kids);
  }
  const strip = el("strip");
  strip.hidden = !ui.strip;
  if (ui.strip) {
    const items = ui.strip.items.map((s) => {
      const item = make("span", `step${s.done ? " done" : ""}${s.next ? " next" : ""}`);
      item.append(make("b", "", s.button), make("span", "", s.label));
      return item;
    });
    if (ui.strip.note) items.push(make("span", "strip-note", ui.strip.note));
    strip.replaceChildren(...items);
  }
}

// T14: the story menu, after Choomstar's missions screen: the route map,
// the fights by chapter, and the picked fight's briefing. Every place,
// number and word comes from the core's `story`.
const SVG = "http://www.w3.org/2000/svg";
const svg = (tag, attrs, text) => {
  const node = document.createElementNS(SVG, tag);
  Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, v));
  if (text !== undefined) node.textContent = text;
  return node;
};
// T6: the room code box and its button; Enter presses it too
function codeField(f) {
  const form = make("div", "code-field");
  const label = make("label", "code-label", f.label);
  const input = make("input", "code-input", "");
  input.maxLength = f.max;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", f.label);
  label.append(input);
  const go = make("button", "main", f.button);
  go.dataset.act = f.act;
  go.addEventListener("click", () => press(f.act, input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") press(f.act, input.value);
  });
  form.append(label, go);
  return form;
}

const button = (b) => {
  const node = make("button", b.main ? "main" : "", b.label);
  node.dataset.act = b.act;
  node.dataset.value = b.value;
  // T29: the button a pad has focused, and the pad button that presses it
  if (b.focus) {
    node.classList.add("focused");
    if (b.pad) node.append(make("span", "pad-key", b.pad));
  }
  node.addEventListener("click", () => press(b.act, b.value));
  return node;
};

// T57: the Moves screen: each move and string by group, its buttons on
// the device in use, a line about it and a looping video of the hero doing
// it, all from the core's `moves`. The video element is made once and kept,
// so a new pick only changes its source.
let movesVideo = null;
let lastMoves = "";
function drawMoves(m) {
  const box = el("moves");
  if (!movesVideo) {
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    movesVideo = make("video", "moves-video");
    movesVideo.muted = true;
    movesVideo.loop = true;
    movesVideo.playsInline = true;
    movesVideo.autoplay = !still;
    movesVideo.controls = still;
    movesVideo.setAttribute("playsinline", "");
    const show = make("div", "moves-shown");
    show.append(movesVideo, make("h2", "moves-name"), make("p", "moves-keys"), make("p", "moves-about"));
    box.append(make("div", "moves-head"), make("div", "moves-list"), show);
  }
  const key = JSON.stringify(m);
  if (key === lastMoves) {
    if (movesVideo.autoplay && movesVideo.paused) movesVideo.play().catch(() => {});
    return;
  }
  lastMoves = key;
  box.querySelector(".moves-head").replaceChildren(make("h1", "game-title", m.heading), make("p", "moves-hint", m.hint), button(m.back));
  const list = box.querySelector(".moves-list");
  const groups = m.groups.filter((g) => g.items.length).map((g) => {
    const part = make("div", "moves-group");
    part.append(make("h3", "", g.label));
    g.items.forEach((i) => {
      const b = make("button", "moves-item");
      b.dataset.act = i.act;
      b.dataset.value = i.value;
      b.dataset.picked = i.picked;
      b.append(make("span", "moves-item-name", i.name), make("span", "moves-item-keys", i.keys));
      b.addEventListener("click", () => press(i.act, i.value));
      part.append(b);
    });
    return part;
  });
  list.replaceChildren(...groups);
  const picked = list.querySelector('[data-picked="true"]');
  if (picked) picked.scrollIntoView({ block: "nearest" });
  const s = m.shown;
  box.querySelector(".moves-name").textContent = s.name;
  box.querySelector(".moves-keys").replaceChildren(make("span", "label", s.keys_label), make("b", "", s.keys));
  box.querySelector(".moves-about").textContent = s.about;
  movesVideo.setAttribute("aria-label", s.video_label);
  if (movesVideo.getAttribute("src") !== s.video) {
    movesVideo.src = s.video;
    if (movesVideo.autoplay) movesVideo.play().catch(() => {});
  }
}

// T58: the Controllers screen: each controller the browser reports (its
// slot, name, layout and whether the game reads it), what the game is
// doing, its buttons, and the notes, all from the core's `controllers`
let lastPads = "";
function drawControllers(c) {
  const head = make("div", "pads-head");
  head.append(make("h1", "game-title", c.heading), make("p", "pads-hint", c.hint));
  const status = make("p", "pads-status", c.status);
  status.classList.toggle("waiting", c.waiting);
  status.classList.toggle("lost", c.lost);
  const parts = [head, status];
  if (c.rows.length) {
    const table = make("table", "pads-list");
    const top = make("tr");
    c.columns.forEach((t) => top.append(make("th", "", t)));
    table.append(top);
    c.rows.forEach((r) => {
      const row = make("tr");
      row.dataset.slot = r.slot;
      row.dataset.read = r.read;
      row.dataset.paired = r.paired;
      row.dataset.standard = r.standard;
      row.title = r.id;
      [r.slot, r.name, r.layout, r.state].forEach((t) => row.append(make("td", "", t)));
      table.append(row);
    });
    parts.push(table);
  }
  if (c.empty) parts.push(make("p", "pads-empty", c.empty));
  const buttons = make("div", "buttons");
  c.buttons.forEach((b) => buttons.append(button(b)));
  parts.push(buttons, make("p", "pads-note", c.note), make("p", "pads-steam", c.steam));
  el("controllers").replaceChildren(...parts);
}

// T55: the corner window: the story's numbers moving from before a fight's
// scene or an answer to after it, in a loop the core times
function drawStatPop(p) {
  const key = p ? JSON.stringify(p) : "";
  if (key === lastPop) return;
  lastPop = key;
  let box = document.getElementById("stat-pop");
  if (!p) {
    if (box) box.remove();
    return;
  }
  if (!box) {
    box = make("aside", "stat-pop");
    box.id = "stat-pop";
    box.setAttribute("aria-live", "polite");
    document.body.append(box);
  }
  box.dataset.fade = p.fade;
  const parts = [make("h3", "", p.title)];
  p.rows.forEach((r) => {
    const row = make("div", "pop-row");
    row.dataset.up = r.up;
    row.dataset.moving = p.moving;
    const head = make("p", "pop-head");
    head.append(make("span", "pop-label", r.label), make("span", "pop-delta", r.delta), make("span", "pop-num", `${r.now}/${r.max}`));
    const bar = make("span", "pop-bar");
    const fill = make("span", "pop-fill");
    fill.style.width = `${r.pct}%`;
    bar.append(fill);
    row.append(head, bar);
    parts.push(row);
  });
  if (p.heading) parts.push(make("p", "pop-ending", p.heading));
  box.replaceChildren(...parts);
}

// T83: the fights menu's hero: the look and weapon worn, and the button
// (and, on a pad, the pad button) that opens Hero select; T85: the story
// menu's too, in its own panel
function drawHero(h, kind = "story-hero") {
  const box = make("div", kind);
  const open = button(h.button);
  // a focused button has its pad key already (`button`)
  if (h.button.pad && !h.button.focus) open.append(make("span", "pad-key", h.button.pad));
  box.append(make("h2", "look-heading", h.heading), make("p", "hero-worn", h.worn), open);
  return box;
}

// T83: Hero select, after Ape Race's character select (Peter's game; the
// idea rewritten, nothing copied): the core draws the hero browsed large
// and turning in the arena behind this panel. The panel holds the browsed
// pair's names between arrows that step the focused row, their blurbs, a
// row of hero cards and a row of weapon cards (a locked one dark, with its
// lock word), and confirm and back at its foot. Everything comes from the
// core's `select`; a click browses, the core decides the rest.
function drawSelect(s) {
  const card = (it) => {
    const b = make("button", "select-card");
    b.dataset.act = it.act;
    b.dataset.value = it.value;
    b.dataset.picked = it.picked;
    b.dataset.locked = it.locked;
    b.dataset.worn = it.worn;
    if (it.focus) b.classList.add("focused");
    b.append(make("span", "select-card-name", it.label));
    if (it.locked) b.append(make("span", "select-card-lock", it.lock));
    if (it.worn) b.append(make("span", "select-card-worn", it.worn_label));
    b.addEventListener("click", () => press(it.act, it.value));
    return b;
  };
  const rowOf = (label, items, on) => {
    const part = make("div", "select-row");
    part.dataset.on = on;
    const cards = make("div", "select-cards");
    items.forEach((it) => cards.append(card(it)));
    part.append(make("h3", "", label), cards);
    return part;
  };
  const head = make("header", "select-head");
  head.append(make("h1", "game-title", s.heading), make("p", "select-hint", s.hint));
  const sh = s.shown;
  const named = (cls, text, locked) => {
    const p = make("p", cls, text);
    p.dataset.locked = locked;
    return p;
  };
  const names = make("div", "select-names");
  names.append(named("select-hero", sh.hero, sh.hero_locked), named("select-weapon", sh.weapon, sh.weapon_locked));
  const plate = make("div", "select-plate");
  plate.append(button(s.prev), names, button(s.next));
  const blurbs = make("div", "select-blurbs");
  blurbs.append(named("select-blurb hero-blurb", sh.hero_blurb, sh.hero_locked), named("select-blurb weapon-blurb", sh.weapon_blurb, sh.weapon_locked));
  const foot = make("div", "select-foot");
  const ok = button(s.confirm);
  ok.disabled = !s.confirm.ready;
  if (s.confirm.pad) ok.append(make("span", "pad-key", s.confirm.pad));
  const back = button(s.back);
  if (s.back.pad) back.append(make("span", "pad-key", s.back.pad));
  foot.append(ok, back);
  if (s.playtest) foot.append(button(s.playtest));
  const panel = make("div", "select-panel");
  panel.append(head, plate, blurbs, rowOf(s.heroes_label, s.heroes, s.row === 0), rowOf(s.weapons_label, s.weapons, s.row === 1), foot);
  if (s.note) panel.append(make("p", "select-note", s.note));
  el("select").replaceChildren(panel);
  const focused = panel.querySelector(".select-card.focused");
  if (focused) focused.scrollIntoView({ block: "nearest", inline: "nearest" });
}

// T43: the drawn city and its stops; T53: also on the story menu, where
// the stops are not picked
function drawMap(m, pickable) {
  const chart = svg("svg", { viewBox: m.view, role: "img", "aria-label": m.label });
  // T43: the drawn city under the stops, which open as fights are reached
  if (m.picture) chart.append(svg("image", { class: "city", href: m.picture, x: 0, y: 0, width: m.side, height: m.side }));
  chart.append(svg("path", { class: "road", d: m.road }), svg("path", { class: "road-lit", d: m.lit }));
  m.bands.forEach((b) => chart.append(svg("text", { class: "band", x: b.x, y: b.y }, b.label)));
  m.nodes.forEach((n) => {
    const g = svg("g", { class: n.small ? "node small" : "node", "data-picked": n.picked, "data-done": n.done, "data-value": n.value, tabindex: "-1" });
    g.append(svg("circle", { class: "dot", cx: n.x, cy: n.y, r: n.r || m.r }));
    g.append(svg("text", { class: "node-number", x: n.x, y: n.y }, n.number));
    g.append(svg("text", { class: "node-name", x: n.x, y: n.name_y }, n.name));
    if (n.mark) g.append(svg("text", { class: "node-mark", x: n.mark_x, y: n.y }, n.mark));
    if (pickable) g.addEventListener("click", () => press("pick", n.value));
    chart.append(g);
  });
  return chart;
}

function drawStory(s, title) {
  const head = make("header", "story-head");
  head.append(make("h1", "game-title", title), make("p", "story-tag", s.tag));
  if (s.pad) head.append(make("p", "story-pad", s.pad));
  const actions = make("div", "story-actions");
  s.actions.forEach((b) => actions.append(button(b)));
  head.append(actions);
  if (s.hero) head.append(drawHero(s.hero));
  // T88: the level of New Game+ the fights play at, once one is open
  if (s.levels) {
    const row = make("div", "story-levels");
    row.title = s.levels.about;
    row.append(make("span", "look-heading", s.levels.label));
    s.levels.options.forEach((o) => {
      const b = button(o);
      b.classList.add("level-pick");
      b.dataset.picked = o.picked;
      row.append(b);
    });
    head.append(row);
  }

  const map = make("div", "story-panel story-map");
  // T33: one tab a world; the map and the list show the picked one
  if (s.worlds && s.worlds.length > 1) {
    const tabs = make("div", "story-worlds");
    s.worlds.forEach((w) => {
      const t = make("button", "world-tab", w.label);
      t.dataset.act = w.act;
      t.dataset.value = w.value;
      t.dataset.picked = w.picked;
      t.addEventListener("click", () => press(w.act, w.value));
      tabs.append(t);
    });
    map.append(tabs);
  }
  map.append(drawMap(s.map, true));

  const list = make("div", "story-panel story-list");
  s.chapters.forEach((c) => {
    list.append(make("h2", "", c.label));
    const ol = make("ol");
    c.entries.forEach((e) => {
      const b = make("button", "entry");
      b.dataset.picked = e.picked;
      b.dataset.value = e.value;
      b.append(make("span", "number", e.number), make("span", "name", e.name), make("span", "kind", e.kind), make("span", "mark", e.mark));
      b.addEventListener("click", () => press("pick", e.value));
      b.addEventListener("dblclick", () => press("arena", e.value));
      const li = make("li");
      li.append(b);
      ol.append(li);
    });
    list.append(ol);
  });

  const r = s.brief;
  const brief = make("div", "story-panel story-brief");
  brief.append(make("p", "chapter", r.chapter), make("h3", "", r.title));
  r.lines.forEach((l) => brief.append(make("p", "", l)));
  brief.append(make("h4", "", r.foes_label));
  const foes = make("ul", "foes");
  r.foes.forEach((f) => {
    const li = make("li");
    li.append(make("b", "", f.count), document.createTextNode(f.name));
    foes.append(li);
  });
  brief.append(foes);
  if (r.best && !r.style) brief.append(make("p", "best", r.best));
  // T80: the picked fight's style card, for a pad that cannot hover
  if (r.style) brief.append(drawStyleCard(r.style));
  const go = make("div", "buttons");
  r.buttons.forEach((b) => go.append(button(b)));
  brief.append(go, make("h4", "", r.moves_label));
  const table = make("table", "moves");
  r.moves.forEach(([keys, name]) => {
    const tr = make("tr");
    tr.append(make("td", "", keys), make("td", "", name));
    table.append(tr);
  });
  brief.append(table, make("p", "", s.controls));

  // T80: over a fight on the map or in the list, its style card
  const tip = make("div", "style-tip");
  tip.hidden = true;
  const styles = s.styles || {};
  [...map.querySelectorAll("[data-value]"), ...list.querySelectorAll("[data-value]")].forEach((t) => {
    const c = styles[t.dataset.value];
    if (!c) return;
    t.addEventListener("pointerenter", () => {
      tip.replaceChildren(drawStyleCard(c));
      tip.hidden = false;
    });
    t.addEventListener("pointerleave", () => (tip.hidden = true));
  });

  el("story").replaceChildren(head, map, list, brief, tip);
}

// T80: a fight's style card: what each grade needs on a bar, the best
// run's mark on it, and what scored and what lost points in that run
function drawStyleCard(c) {
  const card = make("div", "style-card");
  card.append(make("h4", "", c.label), make("p", "unit", c.unit));
  const bar = make("div", "grade-bar");
  c.ranks.forEach((r) => {
    const band = make("div", "rank");
    band.dataset.letter = r.letter;
    band.style.left = `${r.left}%`;
    band.style.width = `${r.width}%`;
    band.append(make("span", "tick", r.label));
    bar.append(band);
  });
  if (c.best !== null && c.best !== undefined) {
    const fill = make("div", "fill");
    fill.style.width = `${c.mark}%`;
    const mark = make("div", "mark");
    mark.style.left = `${c.mark}%`;
    bar.append(fill, mark);
  }
  card.append(bar, make("p", "head", c.head));
  if (c.next) card.append(make("p", "next", c.next));
  if (c.lines.length) {
    const t = make("table", "style-run");
    c.lines.forEach((l) => {
      const tr = make("tr");
      if (l.lost) tr.className = "lost";
      if (l.total) tr.className = "total";
      tr.append(make("td", "", l.label), make("td", "", l.value));
      t.append(tr);
    });
    card.append(t);
  }
  return card;
}

// T41: the save: written when the core's count of changes moves; a save
// the core refused is kept beside it once, never overwritten
function keepSave(s) {
  if (!s) return;
  if (s.refused && !refusedKept) {
    store.keepRefused(s.refused);
    refusedKept = true;
  }
  if (s.text && s.serial !== saveSerial) {
    saveSerial = s.serial;
    store.write(s.text);
  }
}

const rgb = (c) => `rgb(${c.join(",")})`;

// One line of the story: the portrait, the speaker's name in their colour
// (none for narration), and the words.
function said(line) {
  const box = make("div", `said${line.name ? "" : " narration"}`);
  box.style.setProperty("--who", rgb(line.rgb));
  if (line.portrait) {
    const img = make("img", "portrait");
    img.src = line.portrait;
    img.alt = line.name;
    box.append(img);
  }
  const words = make("div", "words");
  if (line.name) words.append(make("p", "who", line.name));
  words.append(make("p", "text", line.text));
  box.append(words);
  return box;
}

function drawTalk(t, ending) {
  const parts = t.heading ? [make("p", "talk-heading", t.heading)] : [];
  if (t.title) parts.push(make("h2", "talk-title", t.title));
  if (t.line) {
    const line = said(t.line);
    line.addEventListener("click", () => press("next", ""));
    parts.push(line);
  }
  if (t.answers && t.answers.length) {
    parts.push(make("p", "talk-choose", t.choose));
    const list = make("ol", "answers");
    t.answers.forEach((a) => {
      const b = make("button", a.focus ? "answer focused" : "answer");
      b.append(make("span", "n", a.n), make("span", "", a.text));
      b.dataset.act = "answer";
      b.dataset.value = a.value;
      b.addEventListener("click", () => press("answer", a.value));
      const li = make("li");
      li.append(b);
      list.append(li);
    });
    parts.push(list);
  } else {
    parts.push(make("p", "skip-note", t.next));
  }
  if (t.skip && !(t.choosing)) parts.push(meter(t.skip.label, t.skip.pct, "skip"));
  el("talk").classList.toggle("ending", ending);
  el("talk").replaceChildren(...parts);
}

// T90: the line naming a harder or easier fight
function pathLine(p) {
  const line = make("p", "path-line", p.text);
  line.dataset.version = p.version;
  return line;
}

function drawJournal(j) {
  const parts = [make("h1", "game-title", j.heading)];
  const next = make("div", "journal-next");
  next.append(make("p", "label", j.next.label), make("h2", "", j.next.title));
  // T82: the run's level of New Game+
  if (j.next.level) next.append(make("p", "journal-level", j.next.level));
  // T90: the next fight's version, and why
  if (j.next.path) next.append(pathLine(j.next.path));
  // T64: where the run stands in act four
  // each part of the line ("Act four: …", "Fight 4 of 9") breaks only
  // between parts, never inside one
  if (j.next.where) {
    const w = make("p", "journal-where");
    j.next.where.split(" \u00b7 ").forEach((part, i) => {
      if (i) w.append(" \u00b7 ");
      w.append(make("span", "nowrap", part));
    });
    next.append(w);
  }
  const go = make("div", "buttons");
  j.buttons.forEach((b) => go.append(button(b)));
  next.append(go);
  if (j.pad) next.append(make("p", "story-pad", j.pad));
  // T85: the Next panel and the hero worn on one side; the tabs and the
  // open tab's panel on the other. The core says which tabs there are and
  // which is open; the page draws that one.
  const side = make("div", "journal-side");
  side.append(next);
  if (j.hero) side.append(drawHero(j.hero, "journal-panel journal-hero"));
  const main = make("div", "journal-main");
  const bar = make("div", "journal-tabs");
  bar.setAttribute("role", "tablist");
  j.tabs.forEach((t) => {
    const b = button(t);
    b.classList.add("journal-tab");
    b.dataset.picked = t.picked;
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", t.picked);
    bar.append(b);
  });
  main.append(bar, drawTab(j));
  parts.push(side, main);
  el("journal").replaceChildren(...parts);
}

// T85: the open tab's panel on the story menu
function drawTab(j) {
  // T53: the city at the next stop
  if (j.tab === "map") {
    const mp = make("div", "journal-panel story-map journal-map");
    mp.append(drawMap(j.map, false));
    return mp;
  }
  // T44: the story's state: the side, the convoy and the Holdouts, mercy
  // and cruelty, who is still with you, and the ending you are heading for
  if (j.tab === "state") return drawState(j.state);
  // T81: every ending, reached or with how to reach it
  if (j.tab === "endings") return drawEndings(j.endings);
  if (j.tab === "stand") {
    const stand = make("div", "journal-panel");
    stand.append(make("h3", "", j.stand_label));
    const ul = make("ul", "stand");
    j.stand.forEach((s) => ul.append(make("li", "", s)));
    stand.append(ul);
    return stand;
  }
  if (j.tab === "opening") {
    const o = make("div", "journal-panel opening");
    o.append(make("h3", "", j.opening_label));
    j.opening.forEach((l) => o.append(make("p", "", l)));
    return o;
  }
  const seen = make("div", "journal-panel journal-seen");
  seen.append(make("h3", "", j.seen_label));
  if (!j.seen.length) seen.append(make("p", "", j.none_seen));
  const ol = make("ol", "seen");
  j.seen.forEach((s) => {
    const b = make("button", "entry");
    b.dataset.picked = s.picked;
    b.append(make("span", "number", s.number), make("span", "name", s.title));
    if (s.answer) b.append(make("span", "answer-chosen", s.answer));
    // T53: the pad's focus
    if (s.focus) {
      b.classList.add("focused");
      if (s.pad) b.append(make("span", "pad-key", s.pad));
    }
    b.addEventListener("click", () => press("read", s.value));
    const li = make("li");
    li.append(b);
    ol.append(li);
  });
  seen.append(ol);
  if (j.reading) {
    const r = make("div", "reading");
    j.reading.lines.forEach((l) => r.append(said(l)));
    if (j.reading.answer) r.append(make("p", "answered", j.reading.answer));
    seen.append(r);
  }
  return seen;
}

function drawState(st) {
  const box = make("div", "journal-panel state");
  box.append(make("h3", "", st.label));
  const side = make("div", "side");
  side.append(make("span", "", st.side.left));
  const bar = make("span", "side-bar");
  const mark = make("span", "side-mark");
  mark.style.left = `${st.side.pct}%`;
  bar.append(mark);
  side.append(bar, make("span", "", st.side.right));
  box.append(make("p", "state-label", st.side.label), side);
  st.meters.forEach((m) => box.append(meter(`${m.label} ${m.value}/${m.max}`, m.pct, "state-meter")));
  box.append(make("p", "state-label", st.cast_label));
  const cast = make("div", "cast");
  st.cast.forEach((c) => {
    const chip = make("div", `cast-chip ${c.status}`);
    chip.style.setProperty("--who", rgb(c.rgb));
    if (c.portrait) {
      const img = make("img", "");
      img.src = c.portrait;
      img.alt = c.name;
      chip.append(img);
    }
    chip.append(make("b", "", c.name), make("span", "", c.word));
    cast.append(chip);
  });
  box.append(cast);
  if (st.went) box.append(make("p", "", st.went));
  const end = make("p", "heading-for");
  end.append(make("span", "state-label", st.heading_label), make("b", "", st.heading_for));
  box.append(end);
  return box;
}

// T81: the endings, act two's then act four's, each a chip: reached ones lit
// with what they earn, the rest with how to reach them
function drawEndings(en) {
  const box = make("div", "journal-panel endings");
  box.append(make("h3", "", en.label), make("p", "endings-order", en.order));
  en.groups.forEach((g) => {
    box.append(make("p", "state-label", g.label));
    const row = make("div", "ending-chips");
    g.chips.forEach((c) => {
      const chip = make("div", `ending-chip ${c.got ? "got" : "not-yet"}`);
      chip.dataset.ending = c.id;
      const head = make("div", "ending-head");
      head.append(make("b", "", c.name), make("span", "ending-word", c.word));
      chip.append(head, make("p", "ending-how", c.how));
      if (c.earns) chip.append(make("p", "ending-earns", c.earns));
      row.append(chip);
    });
    box.append(row);
  });
  return box;
}

// T17: the music control (on or off, and a volume) on the title, the menu
// and the pause card; the core holds both settings and says where it shows
function drawMusic(m) {
  const box = el("music");
  box.hidden = !m.shown;
  if (!music) {
    // T37: the tracks in turn, starting over after the last
    music = musicTracks.length ? new Audio(musicTracks[0]) : { paused: true, play: () => Promise.resolve(), pause: () => {} };
    if (musicTracks.length) {
      music.loop = musicTracks.length === 1;
      music.addEventListener("ended", () => {
        musicAt = (musicAt + 1) % musicTracks.length;
        music.src = musicTracks[musicAt];
        music.play().catch(() => {});
      });
    }
    box.querySelector(".music-toggle").addEventListener("click", () => press("music", ""));
    box.querySelector(".music-volume").addEventListener("input", (e) => press("volume", e.target.value));
    const missing = box.querySelector(".music-missing");
    missing.textContent = m.missing;
    missing.hidden = musicTracks.length > 0;
  }
  box.querySelector(".music-label").textContent = m.label;
  const toggle = box.querySelector(".music-toggle");
  toggle.textContent = m.on ? m.on_label : m.off_label;
  toggle.setAttribute("aria-pressed", String(m.on));
  const slider = box.querySelector(".music-volume");
  slider.max = m.max;
  slider.setAttribute("aria-label", m.volume_label);
  if (document.activeElement !== slider) slider.value = m.volume;
  music.volume = m.volume / m.max;
  if (m.on && heard && music.paused) music.play().catch(() => {});
  if (!m.on && !music.paused) music.pause();
}

// T18: a named combo's name across the top, restarted for each new one
function drawCombo(c) {
  const box = el("combo");
  box.hidden = !c;
  if (!c || c.serial === comboSerial) return;
  comboSerial = c.serial;
  box.querySelector(".combo-name").textContent = c.name;
  box.classList.remove("pop");
  void box.offsetWidth;
  box.classList.add("pop");
}

function press(act, value) {
  heard = true;
  if (act === "start") audio.unlock();
  const res = JSON.parse(game.act(act, value));
  if (res.error) el("message").textContent = res.error;
  drawUi(true);
  if (playing()) engage();
}

// ---------------------------------------------------------------- the loop

function loop(now) {
  pad = pollPad();
  game.frame(now);
  // T6: what the match has for the other browsers goes out every frame
  online.pump();
  for (const e of JSON.parse(game.events())) {
    if (e.kind === "sound") audio.play(e.name, e.rate * Q, e.gain * Q);
    if (e.kind === "rumble") rumble(e.name);
    if (e.kind === "screen") drawUi(true);
  }
  // T36: the finisher's flash and bars, every frame
  const [flash, bars] = game.cinema();
  el("flash").style.opacity = flash;
  el("bars").style.setProperty("--bars", bars);
  game.render();
  const v = game.scenery_version();
  if (v !== sceneryVersion) {
    sceneryVersion = v;
    renderer.scenery(game.scenery());
  }
  renderer.setUniforms(game.uniforms(), game.clear_color());
  renderer.frame(game.mats(), game.draws(), game.scene());
  if (now - lastUi >= N.ui_every_ms) {
    lastUi = now;
    drawUi(false);
    document.body.dataset.probe = game.probe();
  }
  requestAnimationFrame(loop);
}

async function main() {
  await init();
  N = JSON.parse(numbers());
  Q = unit();
  const [vertex, fragment, recipes, h, d, words, tune] = await Promise.all([
    text("data/shaders/scene.vert"),
    text("data/shaders/scene.frag"),
    json("data/audio.json"),
    json("data/haptics.json"),
    json("data/display.json"),
    json("data/text.json"),
    json("data/music.json"),
  ]);
  musicTracks = tune.tracks || [];
  haptics = h;
  display = d;
  game = new Game();
  online = makeOnline(game, () => drawUi(true));
  // T6: the build, which another player's must match to play together
  fetch("build.txt?v=0983a1c59169")
    .then((r) => (r.ok ? r.text() : ""))
    .then((t) => {
      if (t) game.act("online_build", t.trim());
    })
    .catch(() => {});
  // T78: the link's ?for= word goes to the core, which decides what it opens
  const link = new URLSearchParams(location.search).get("for");
  if (link) game.act("for", link);
  // T75: the title's splash is the one the core picks for that link
  const shot = JSON.parse(game.ui()).splash;
  // T79: a full-size video, muted and looping; where motion is reduced it
  // stays on its poster, the still
  const splash = document.querySelector("#splash video");
  splash.poster = shot.still;
  splash.src = shot.motion;
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) splash.play().catch(() => {});
  // T41: the core reads the save; the page only hands it over
  game.act("load_save", store.read());
  renderer = makeRenderer(el("view"), N, { vertex, fragment }, (id) => mesh(id));
  if (!renderer) {
    el("message").textContent = words.no_webgl;
    document.body.dataset.ready = "true";
    return;
  }
  display.slow = renderer.software(display.software);
  // T16: the core leaves the grass out for a software renderer
  // (`?detail=full` keeps it, for the journal's pictures)
  if (display.slow && new URLSearchParams(location.search).get("detail") !== "full") game.act("software", "1");
  // T52: the playtest switch: ?playtest shows a button that opens everything
  if (new URLSearchParams(location.search).has("playtest")) game.act("playtest", "1");
  audio = makeAudio(recipes, noise(N.noise_samples));
  listen();
  resize();
  drawUi(true);
  document.body.dataset.ready = "true";
  requestAnimationFrame(loop);
}

main();
