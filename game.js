/* Kaboo rules engine. Runs on the server for online games and in the browser for practice. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Kaboo = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_PLAYERS = 6;
  const PENALTY_CARDS = 2;
  const KABOO_PENALTY = 10;
  const REVEAL_MS = 5000;
  const LAST_CALL_MS = 6000;

  const isRed = (c) => c.s === 'H' || c.s === 'D';
  function value(c) {
    if (c.r === 'JK') return 0;
    if (c.r === 'A') return 1;
    if (c.r === 'K') return isRed(c) ? -2 : 20;
    if (c.r === 'Q' || c.r === 'J') return 20;
    return Number(c.r);
  }
  const POWERS = { 7: 'own', 8: 'own', 9: 'other', 10: 'other', J: 'blind', Q: 'blind', K: 'king' };
  const SUIT = { H: '♥', D: '♦', S: '♠', C: '♣' };
  const cardName = (c) => (c.r === 'JK' ? 'Joker' : c.r + SUIT[c.s]);
  const face = (c) => ({ r: c.r, s: c.s, v: value(c) });

  class Game {
    constructor(opts) {
      opts = opts || {};
      this.rng = opts.rng || Math.random;
      this.cfg = { target: 100 };
      this.players = [];
      this.hostId = null;
      this.phase = 'lobby'; // lobby, peek, play, lastcall, roundEnd, gameOver
      this.round = 0;
      this.dealer = -1;
      this.nextId = 1;
      this.log = [];
      this.fx = { n: 0, spots: [] };
      this.clearTable();
    }
    clearTable() {
      this.deck = []; this.discard = []; this.seq = (this.seq || 0) + 1; this.snapOpen = false; this.pileLocked = false;
      this.turn = null; this.stage = null; this.held = null; this.power = null; this.give = null;
      this.caller = null; this.reveals = []; this.deadline = null; this.results = null;
    }

    // ---------- helpers ----------
    p(id) { return this.players.find((x) => x.id === id); }
    active() { return this.players.filter((x) => !x.out); }
    say(t) { this.log.push(t); if (this.log.length > 30) this.log.shift(); }
    mark(spots) { this.fx = { n: this.fx.n + 1, spots }; }
    shuffle(a) {
      for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(this.rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
      return a;
    }
    top() { return this.discard[this.discard.length - 1] || null; }
    pull() {
      if (!this.deck.length && this.discard.length > 1) {
        const top = this.discard.pop();
        this.deck = this.shuffle(this.discard).map((c) => ({ id: this.nextId++, r: c.r, s: c.s }));
        this.discard = [top];
        this.say('Deck ran out, so the discards were reshuffled');
      }
      return this.deck.pop() || null;
    }
    toDiscard(c) { this.discard.push(c); this.seq++; this.snapOpen = true; this.pileLocked = false; }
    addCard(p, c) {
      const hole = p.hand.indexOf(null);
      if (hole >= 0) { p.hand[hole] = c; return hole; }
      p.hand.push(c); return p.hand.length - 1;
    }
    // Anyone who was watching the table would know this card. Only computer players use this.
    learn(ids, c) { for (const p of this.players) if (p.bot && (ids === 'all' || ids.includes(p.id))) p.known.add(c.id); }
    reveal(to, pid, slot, now) {
      const c = this.p(pid).hand[slot];
      this.reveals.push({ to, pid, slot, c, until: now + REVEAL_MS });
      this.learn(to, c);
    }
    cleanReveals(now) {
      this.reveals = this.reveals.filter((r) => r.until > now && this.p(r.pid) && this.p(r.pid).hand[r.slot] === r.c);
    }

    // ---------- people ----------
    addPlayer(name, bot) {
      if (this.phase !== 'lobby' && this.phase !== 'gameOver') throw new Error('That game is already in progress. Ask them to add you after it ends.');
      if (this.active().length >= MAX_PLAYERS) throw new Error('That room is full');
      name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 14);
      if (!name) throw new Error('Enter your name first');
      let n = name, i = 2;
      while (this.players.some((p) => p.name.toLowerCase() === n.toLowerCase())) n = name + ' ' + i++;
      const p = { id: 'p' + this.nextId++, name: n, bot: !!bot, hand: [], known: new Set(), score: 0, out: false, ready: false, connected: true };
      this.players.push(p);
      if (!this.hostId && !bot) this.hostId = p.id;
      return p;
    }
    isHost(id) {
      if (id === this.hostId) return true;
      const h = this.p(this.hostId);
      return !h || h.out || !h.connected;
    }
    removePlayer(id, now) {
      const p = this.p(id);
      if (!p || p.out) return;
      this.say(p.name + ' left the game');
      if (this.phase === 'lobby' || this.phase === 'gameOver') {
        this.players = this.players.filter((x) => x !== p);
      } else {
        if (this.give && (this.give.from === id || this.give.to === id)) {
          if (this.give.from === id) this.autoGive(); else this.give = null;
        }
        p.out = true;
        const mine = p.hand.filter(Boolean);
        p.hand = [];
        if (this.turn === id) {
          if (this.held) { mine.push(this.held); this.held = null; }
          this.power = null;
        }
        this.discard.unshift(...mine);
        this.checkKing(now);
      }
      if (this.hostId === id) {
        const next = this.active().find((x) => !x.bot && x.connected) || this.active().find((x) => !x.bot);
        this.hostId = next ? next.id : null;
      }
      if (this.phase === 'lobby' || this.phase === 'gameOver') return;
      if (this.active().length < 2) { this.toLobby(); this.say('Not enough players, so the game ended'); return; }
      if (this.phase === 'peek') this.checkReady();
      else if (this.phase === 'play' && this.turn === id) this.endTurn(now);
    }
    toLobby() {
      this.phase = 'lobby'; this.players = this.active(); this.clearTable(); this.round = 0;
      for (const p of this.players) { p.score = 0; p.hand = []; p.ready = false; }
    }

    // ---------- rounds ----------
    deal() {
      this.players = this.active();
      this.clearTable();
      this.round++;
      this.dealer = (this.dealer + 1) % this.players.length;
      const d = [];
      for (const s of 'HDSC') for (const r of ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']) d.push({ r, s });
      d.push({ r: 'JK', s: 'H' }, { r: 'JK', s: 'S' });
      this.deck = this.shuffle(d).map((c) => ({ id: this.nextId++, r: c.r, s: c.s }));
      for (const p of this.players) {
        p.ready = !!p.bot; p.known = new Set();
        p.hand = [this.deck.pop(), this.deck.pop(), this.deck.pop(), this.deck.pop()];
        if (p.bot) { p.known.add(p.hand[2].id); p.known.add(p.hand[3].id); }
      }
      this.phase = 'peek';
      this.log = [];
      this.say('Round ' + this.round + '. Memorize your bottom two cards');
      this.checkReady();
    }
    checkReady() {
      if (!this.active().every((p) => p.ready)) return;
      this.phase = 'play';
      this.toDiscard(this.deck.pop());
      let i = this.dealer;
      do { i = (i + 1) % this.players.length; } while (this.players[i].out);
      this.turn = this.players[i].id; this.stage = 'start';
      this.say(this.players[i].name + ' goes first');
    }
    endTurn(now) {
      this.held = null; this.power = null; this.stage = 'start';
      let i = this.players.findIndex((p) => p.id === this.turn);
      for (;;) {
        i = (i + 1) % this.players.length;
        const p = this.players[i];
        if (p.id === this.caller) {
          this.phase = 'lastcall'; this.turn = null; this.stage = null; this.deadline = now + LAST_CALL_MS;
          this.say('Last chance to snap');
          return;
        }
        if (!p.out) { this.turn = p.id; return; }
      }
    }
    score() {
      const act = this.active();
      const raw = act.map((p) => ({ id: p.id, name: p.name, cards: p.hand.filter(Boolean).reduce((t, c) => t + value(c), 0) }));
      const low = Math.min(...raw.map((r) => r.cards));
      for (const r of raw) {
        r.penalty = r.id === this.caller && r.cards > low ? KABOO_PENALTY : 0;
        r.low = r.cards === low;
        r.total = this.p(r.id).score += r.cards + r.penalty;
      }
      this.reveals = []; this.deadline = null; this.snapOpen = false;
      const over = act.some((p) => p.score >= this.cfg.target);
      const best = Math.min(...act.map((p) => p.score));
      this.results = { rows: raw, winners: over ? act.filter((p) => p.score === best).map((p) => p.name) : null };
      this.phase = over ? 'gameOver' : 'roundEnd';
    }
    nextDeadline() {
      const t = this.reveals.map((r) => r.until);
      if (this.deadline && !this.give) t.push(this.deadline);
      return t.length ? Math.min(...t) : null;
    }
    tick(now) {
      this.cleanReveals(now);
      if (this.phase === 'lastcall' && !this.give && now >= this.deadline) this.score();
    }

    // ---------- snapping ----------
    locked(pid) { return !!pid && this.caller === pid; }
    canUse(me, kind) {
      const some = (p) => p.hand.some(Boolean);
      if (kind === 'own') return some(me);
      return this.active().some((p) => p !== me && !this.locked(p.id) && some(p)) && (kind !== 'blind' || some(me));
    }
    autoGive() {
      const from = this.p(this.give.from);
      const slots = from.hand.map((c, i) => (c ? i : -1)).filter((i) => i >= 0);
      if (slots.length) this.doGive(slots[Math.floor(this.rng() * slots.length)]); else this.give = null;
    }
    doGive(slot) {
      const g = this.give, from = this.p(g.from), to = this.p(g.to);
      const c = from.hand[slot];
      from.hand[slot] = null;
      to.hand[g.slot] = c;
      this.give = null;
      this.say(from.name + ' gave ' + to.name + ' a card');
      this.mark([[from.id, slot], [to.id, g.slot]]);
    }
    checkKing(now) {
      // The card a king was looking at can be snapped away before the trade is decided
      const k = this.power;
      if (!k || !k.look) return;
      const t = this.p(k.look.pid);
      if (!t || t.out || t.hand[k.look.slot] !== k.look.c) this.endTurn(now);
    }
    snap(me, a, now) {
      if (this.phase !== 'play' && this.phase !== 'lastcall') throw new Error('You can only snap while a round is being played');
      if (a.seq !== this.seq || !this.snapOpen || this.give) throw new Error('Too late, no penalty');
      const t = this.p(a.pid);
      const c = t && t.hand[a.slot];
      if (!c) throw new Error('That card is gone, no penalty');
      if (this.locked(me.id) || this.locked(t.id)) throw new Error('Cards are locked for whoever called Kaboo');
      if (c.r === this.top().r) {
        t.hand[a.slot] = null;
        this.toDiscard(c);
        this.snapOpen = false; this.pileLocked = true; // first snap only, and a snapped pair cannot be picked up
        this.say(me.name + ' snapped ' + (t === me ? 'their own ' : t.name + "'s ") + cardName(c));
        this.mark([[t.id, a.slot]]);
        if (t !== me && me.hand.some(Boolean)) this.give = { from: me.id, to: t.id, slot: a.slot };
        if (this.phase === 'lastcall') this.deadline = now + LAST_CALL_MS;
      } else {
        this.reveal('all', t.id, a.slot, now);
        const spots = [[t.id, a.slot]];
        for (let i = 0; i < PENALTY_CARDS; i++) { const x = this.pull(); if (x) spots.push([me.id, this.addCard(me, x)]); }
        this.say(me.name + ' snapped wrong and takes ' + PENALTY_CARDS + ' cards');
        this.mark(spots);
      }
      this.checkKing(now);
    }

    // ---------- every move a player can make ----------
    act(id, a, now) {
      const me = this.p(id);
      if (!me || me.out) throw new Error('You are not in this game');
      if (!a || typeof a !== 'object') throw new Error('Bad move');
      this.cleanReveals(now);
      const host = () => { if (!this.isHost(id)) throw new Error('Only the host can do that'); };
      const slotOk = (p, s) => Number.isInteger(s) && p && !p.out && !!p.hand[s];

      switch (a.t) {
        case 'config': {
          host();
          if (this.phase !== 'lobby' && this.phase !== 'gameOver') throw new Error('Settings are locked during a game');
          if ([50, 75, 100].includes(a.target)) this.cfg.target = a.target;
          return;
        }
        case 'addBot': {
          host();
          const names = ['Waffles', 'Pickles', 'Biscuit', 'Nugget', 'Pepper'];
          this.addPlayer(names.find((n) => !this.players.some((p) => p.name === n)) || 'Robot', true);
          return;
        }
        case 'remove': host(); this.removePlayer(a.pid, now); return;
        case 'leave': this.removePlayer(id, now); return;
        case 'start':
          host();
          if (this.phase !== 'lobby' && this.phase !== 'gameOver') throw new Error('Already started');
          if (this.active().length < 2) throw new Error('You need at least 2 players');
          this.round = 0;
          for (const p of this.players) p.score = 0;
          this.deal(); return;
        case 'next': host(); if (this.phase !== 'roundEnd') throw new Error('The round is not over'); this.deal(); return;
        case 'lobby': host(); if (this.phase !== 'gameOver') throw new Error('The game is not over'); this.toLobby(); return;
        case 'ready': if (this.phase === 'peek') { me.ready = true; this.checkReady(); } return;
        case 'snap': this.snap(me, a, now); return;
        case 'give':
          if (!this.give || this.give.from !== id) throw new Error('You have no card to give');
          if (!slotOk(me, a.slot)) throw new Error('Pick one of your cards');
          this.doGive(a.slot); this.checkKing(now); return;
        case 'hide': this.reveals = this.reveals.filter((r) => !(r.to !== 'all' && r.to.includes(id))); return;
      }

      // Everything below is a turn move
      if (this.phase !== 'play' || this.turn !== id) throw new Error('It is not your turn');
      if (this.give) throw new Error('Hang on, ' + this.p(this.give.from).name + ' is giving a card');

      if (this.stage === 'start') {
        if (a.t === 'draw') {
          const c = this.pull();
          if (!c) { this.say('No cards left to draw'); this.endTurn(now); return; }
          this.held = c; this.stage = 'held'; this.learn([id], c);
          this.say(me.name + ' drew a card'); return;
        }
        if (a.t === 'take') {
          if (this.pileLocked) throw new Error('That pair was snapped, so it cannot be picked up');
          if (!slotOk(me, a.slot)) throw new Error('Pick one of your cards');
          const c = this.discard.pop(), old = me.hand[a.slot];
          me.hand[a.slot] = c; this.learn('all', c);
          this.toDiscard(old);
          this.say(me.name + ' took the ' + cardName(c) + ' and discarded ' + cardName(old));
          this.mark([[id, a.slot]]); this.endTurn(now); return;
        }
        if (a.t === 'kaboo') {
          if (this.caller) throw new Error('Kaboo was already called');
          this.caller = id;
          this.say(me.name + ' called KABOO! Everyone else gets one last turn');
          this.endTurn(now); return;
        }
      }
      if (this.stage === 'held') {
        if (a.t === 'swap') {
          if (!slotOk(me, a.slot)) throw new Error('Pick one of your cards');
          const old = me.hand[a.slot];
          me.hand[a.slot] = this.held; this.held = null;
          this.toDiscard(old);
          this.say(me.name + ' swapped a card and discarded ' + cardName(old));
          this.mark([[id, a.slot]]); this.endTurn(now); return;
        }
        if (a.t === 'discard') {
          const c = this.held; this.held = null;
          this.toDiscard(c);
          this.say(me.name + ' discarded ' + cardName(c));
          if (POWERS[c.r] && this.canUse(me, POWERS[c.r])) { this.stage = 'power'; this.power = { kind: POWERS[c.r], look: null }; } else this.endTurn(now);
          return;
        }
      }
      if (this.stage === 'power') {
        const k = this.power;
        if (a.t === 'waive') { this.say(me.name + (k.look ? ' kept their cards' : ' passed on the power')); this.endTurn(now); return; }
        const t = this.p(a.pid);
        if (a.t === 'peek' && (k.kind === 'own' || k.kind === 'other' || (k.kind === 'king' && !k.look))) {
          if (!slotOk(t, a.slot)) throw new Error('Pick a card');
          if (k.kind === 'own' && t !== me) throw new Error('This power looks at your own card');
          if (k.kind !== 'own' && t === me) throw new Error("This power looks at someone else's card");
          if (this.locked(t.id)) throw new Error('Cards are locked for whoever called Kaboo');
          if (k.kind === 'king') {
            k.look = { pid: t.id, slot: a.slot, c: t.hand[a.slot] };
            this.learn([id], k.look.c);
            this.say(me.name + ' looked at a card from ' + t.name);
            this.mark([[t.id, a.slot]]); return;
          }
          this.reveal([id], t.id, a.slot, now);
          this.say(me.name + ' peeked at ' + (t === me ? 'their own card' : 'a card from ' + t.name));
          this.mark([[t.id, a.slot]]); this.endTurn(now); return;
        }
        if (a.t === 'trade' && (k.kind === 'blind' || k.look)) {
          const tp = k.look ? this.p(k.look.pid) : t, ts = k.look ? k.look.slot : a.slot;
          if (!slotOk(me, a.mine)) throw new Error('Pick one of your cards');
          if (!slotOk(tp, ts) || tp === me) throw new Error("Pick someone else's card");
          if (this.locked(tp.id)) throw new Error('Their cards are locked');
          [me.hand[a.mine], tp.hand[ts]] = [tp.hand[ts], me.hand[a.mine]];
          this.say(me.name + ' traded a card with ' + tp.name);
          this.mark([[id, a.mine], [tp.id, ts]]); this.endTurn(now); return;
        }
      }
      throw new Error('You cannot do that right now');
    }

    // ---------- what one player is allowed to see ----------
    view(id, now) {
      const open = this.phase === 'roundEnd' || this.phase === 'gameOver';
      const myTurn = this.turn === id;
      return {
        you: id, host: this.hostId, canHost: this.isHost(id), phase: this.phase, round: this.round, cfg: this.cfg,
        players: this.active().map((p) => ({
          id: p.id, name: p.name, bot: p.bot, connected: p.connected, score: p.score, ready: p.ready,
          hand: p.hand.map((c, i) => {
            if (!c) return null;
            const seen = open || (this.phase === 'peek' && p.id === id && !p.ready && i >= 2) ||
              (myTurn && this.power && this.power.look && this.power.look.c === c) ||
              this.reveals.some((r) => r.c === c && r.until > now && (r.to === 'all' || r.to.includes(id)));
            return seen ? face(c) : { down: true };
          }),
        })),
        turn: this.turn, stage: this.stage, deck: this.deck.length, top: this.top() && face(this.top()),
        seq: this.seq, snapOpen: this.snapOpen, pileLocked: this.pileLocked, caller: this.caller,
        held: myTurn && this.held ? face(this.held) : null,
        power: this.power ? { kind: this.power.kind, looked: !!this.power.look } : null,
        give: this.give, results: this.results, log: this.log.slice(-4), fx: this.fx,
        lastCallMs: this.phase === 'lastcall' ? Math.max(0, this.deadline - now) : null,
      };
    }
  }

  // ---------- computer players: they only use cards they have legitimately seen ----------
  function botMove(g, me) {
    const mine = me.hand.map((c, i) => (c ? { i, c, v: me.known.has(c.id) ? value(c) : null } : null)).filter(Boolean);
    const guess = (x) => (x.v === null ? 7.5 : x.v);
    const worst = mine.slice().sort((a, b) => guess(b) - guess(a))[0];
    const others = [];
    for (const p of g.active()) if (p !== me && !g.locked(p.id)) p.hand.forEach((c, i) => c && others.push({ pid: p.id, slot: i, v: me.known.has(c.id) ? value(c) : null }));
    const pick = (l) => l[Math.floor(g.rng() * l.length)];
    if (g.give && g.give.from === me.id) return { t: 'give', slot: worst.i };
    if (g.give || g.turn !== me.id) return null;
    if (g.stage === 'start') {
      const sum = mine.reduce((t, x) => t + guess(x), 0);
      if (!g.caller && mine.every((x) => x.v !== null) && sum <= 5) return { t: 'kaboo' };
      if (!g.caller && !g.deck.length && g.discard.length < 2) return { t: 'kaboo' }; // nothing left to draw
      const top = value(g.top());
      if (worst && !g.pileLocked && top <= 3 && guess(worst) > top + 2) return { t: 'take', slot: worst.i };
      return { t: 'draw' };
    }
    if (g.stage === 'held') {
      if (worst && value(g.held) < guess(worst) - 0.5) return { t: 'swap', slot: worst.i };
      return { t: 'discard' };
    }
    const unseen = others.filter((o) => o.v === null);
    const k = g.power;
    if (k.kind === 'own') { const u = mine.find((x) => x.v === null); return u ? { t: 'peek', pid: me.id, slot: u.i } : { t: 'waive' }; }
    if (k.kind === 'other') { const o = pick(unseen); return o ? { t: 'peek', pid: o.pid, slot: o.slot } : { t: 'waive' }; }
    if (k.kind === 'blind') {
      const low = others.filter((o) => o.v !== null && worst && o.v < guess(worst) - 2).sort((a, b) => a.v - b.v)[0];
      const o = low || (worst && guess(worst) >= 9 ? pick(unseen) : null);
      return o ? { t: 'trade', mine: worst.i, pid: o.pid, slot: o.slot } : { t: 'waive' };
    }
    if (!k.look) { const o = pick(unseen); return o && worst ? { t: 'peek', pid: o.pid, slot: o.slot } : { t: 'waive' }; }
    return worst && value(k.look.c) < guess(worst) - 1 ? { t: 'trade', mine: worst.i } : { t: 'waive' };
  }
  function botSnap(g, me) {
    if (!g.snapOpen || g.give || g.locked(me.id) || (g.phase !== 'play' && g.phase !== 'lastcall')) return null;
    for (const p of [me, ...g.active().filter((x) => x !== me)]) {
      if (g.locked(p.id)) continue;
      const slot = p.hand.findIndex((c) => c && me.known.has(c.id) && c.r === g.top().r && (p !== me || value(c) > 0));
      if (slot >= 0) return { t: 'snap', pid: p.id, slot, seq: g.seq };
    }
    return null;
  }

  /* Runs timers and computer players for one game. onChange fires after anything happens. */
  class Runner {
    constructor(game, onChange) { this.g = game; this.onChange = onChange; this.timers = new Set(); this.snapSeq = null; this.moving = false; this.clock = null; this.dead = false; }
    later(ms, fn) { const t = setTimeout(() => { this.timers.delete(t); if (!this.dead) fn(); }, ms); this.timers.add(t); return t; }
    act(id, a) { this.g.act(id, a, Date.now()); this.changed(); }
    changed() { if (this.dead) return; this.onChange(); this.plan(); }
    plan() {
      const g = this.g;
      if (this.clock) { clearTimeout(this.clock); this.timers.delete(this.clock); this.clock = null; }
      const at = g.nextDeadline();
      if (at !== null) this.clock = this.later(Math.max(0, at - Date.now()) + 15, () => { g.tick(Date.now()); this.changed(); });
      const bots = g.active().filter((p) => p.bot);
      if (!bots.length) return;
      if (this.snapSeq !== g.seq) {
        this.snapSeq = g.seq;
        for (const b of bots) {
          if (Math.random() > 0.7) continue;
          const seq = g.seq;
          this.later(1600 + Math.random() * 2600, () => {
            if (g.seq !== seq || b.out) return;
            const s = botSnap(g, b);
            if (s) try { this.act(b.id, s); } catch (e) { /* someone was faster */ }
          });
        }
      }
      if (!this.moving && bots.some((b) => botMove2(g, b))) {
        this.moving = true;
        this.later(g.stage === 'start' ? 2200 : 1500, () => {
          this.moving = false;
          const b = g.active().find((p) => p.bot && botMove2(g, p));
          const m = b && botMove2(g, b);
          if (m) try { this.act(b.id, m); return; } catch (e) { /* fall through to replan */ }
          this.plan();
        });
      }
    }
    stop() { this.dead = true; for (const t of this.timers) clearTimeout(t); this.timers.clear(); }
  }
  function botMove2(g, b) { return g.phase === 'play' || g.give ? botMove(g, b) : null; }

  return { Game, Runner, botMove: botMove2, botSnap, value, face, cardName, MAX_PLAYERS };
});
