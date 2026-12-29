// Multiplayer backend: one Durable Object per room, addressed by its 6-digit PIN.
// Dealing and vote counting happen here, so a player's phone only ever receives its own role.
import { DurableObject } from 'cloudflare:workers';

// role id -> how many of it one game may have (keep in step with ROLES in werewolf-deal.html)
const ROLE_MAX = {
  werewolf: 20, wolfking: 1, whitewolf: 1, wolfbeauty: 1, hiddenwolf: 1,
  seer: 1, witch: 1, hunter: 1, guard: 1, idiot: 1, knight: 1, gravekeeper: 1,
  villager: 50, cupid: 1, mixed: 1,
};
const MIN = 4, MAX = 60;
const HOUR = 3600e3;
const ROOM_TTL = 12 * HOUR;             // a room is deleted this long after its last activity
const FAIL_LIMIT = 40, FAIL_WINDOW = 10 * 60e3; // wrong passwords allowed per IP and room
const RESET_TTL = 60e3;                 // how long a request to abandon the game stays open
const CLOSE_GONE = 4001;                // tells the page not to reconnect

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (error, status = 400) => json({ error }, status);
const randomToken = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
const randomInt = n => crypto.getRandomValues(new Uint32Array(1))[0] % n;

function shuffle(a){
  for (let i = a.length - 1; i > 0; i--){
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function cleanConfig(c){
  if (!c || !Number.isInteger(c.n) || c.n < MIN || c.n > MAX || !c.roles || typeof c.roles !== 'object') return null;
  const roles = {};
  let sum = 0;
  for (const [id, max] of Object.entries(ROLE_MAX)){
    const k = c.roles[id] || 0;
    if (!Number.isInteger(k) || k < 0 || k > max) return null;
    if (k) roles[id] = k;
    sum += k;
  }
  return sum === c.n ? { n: c.n, roles, sheriff: !!c.sheriff } : null;
}
const cleanPassword = p => typeof p === 'string' && p.trim().length >= 4 && p.trim().length <= 20 ? p.trim() : null;
const cleanName = s => typeof s === 'string' ? [...s.replace(/[\u0000-\u001f\u007f]/g, '').trim()].slice(0, 12).join('') : '';

export default {
  async fetch(request, env){
    const { pathname } = new URL(request.url);
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const body = async () => { try { return (await request.json()) || {}; } catch (e) { return {}; } };

    if (pathname === '/api/rooms' && request.method === 'POST'){
      if (!(await env.CREATE_LIMIT.limit({ key: ip })).success) return fail('開房太頻繁，請稍後再試', 429);
      const b = await body();
      const password = cleanPassword(b.password), config = cleanConfig(b.config);
      if (!password) return fail('密碼需要 4–20 個字');
      if (!config) return fail('角色配置不正確');
      // the page picks the PIN so the moderator can see it before opening the room
      if (!/^\d{6}$/.test(b.pin)) return fail('PIN 碼不正確');
      const token = await env.ROOMS.get(env.ROOMS.idFromName(b.pin)).create(b.pin, password, config);
      return token ? json({ pin: b.pin, token }) : fail('這組 PIN 碼剛好有人使用，已換一組新的', 409);
    }

    const m = pathname.match(/^\/api\/rooms\/(\d{6})\/(join|ws)$/);
    if (!m) return fail('找不到這個功能', 404);
    const room = env.ROOMS.get(env.ROOMS.idFromName(m[1]));

    if (m[2] === 'join' && request.method === 'POST'){
      if (!(await env.JOIN_LIMIT.limit({ key: ip })).success) return fail('嘗試太頻繁，請稍後再試', 429);
      const b = await body();
      const r = await room.join(typeof b.password === 'string' ? b.password.trim() : '', cleanName(b.name), ip);
      return r.error ? fail(r.error, 403) : json(r);
    }
    if (m[2] === 'ws' && request.headers.get('Upgrade') === 'websocket') return room.fetch(request);
    return fail('請求方式不正確', 405);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env){
    super(ctx, env);
    this.room = null;
    ctx.blockConcurrencyWhile(async () => { this.room = (await ctx.storage.get('room')) || null; });
    // heartbeats are answered without waking the object
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /* ---------- lifecycle ---------- */
  save(){
    this.ctx.storage.put('room', this.room);
    this.ctx.storage.setAlarm(this.room.reset ? this.room.reset.until : Date.now() + ROOM_TTL);
  }
  async create(pin, password, config){
    if (this.room) return null;
    this.room = {
      pin, password, config, host: randomToken(), phase: 'lobby', game: 0,
      players: [], deck: [], mixedSide: null, seen: [], election: null, sheriff: null, hostState: null, fails: {},
    };
    this.save();
    return this.room.host;
  }
  async join(password, name, ip){
    const R = this.room;
    const wrong = { error: 'PIN 碼或密碼錯誤' }; // same answer for an unknown room
    if (!R) return wrong;
    const now = Date.now();
    for (const k in R.fails) if (R.fails[k].until < now) delete R.fails[k];
    if (R.fails[ip] && R.fails[ip].n >= FAIL_LIMIT) return { error: '密碼錯誤太多次，請 10 分鐘後再試' };
    if (password !== R.password){
      const f = R.fails[ip] || (R.fails[ip] = { n: 0, until: now + FAIL_WINDOW });
      f.n++;
      this.ctx.storage.put('room', R);
      return wrong;
    }
    if (!name) return { error: '請輸入暱稱' };
    if (R.players.some(p => p.name === name)) return { error: '這個暱稱已經有人使用' };
    const seat = this.freeSeat();
    if (!seat) return { error: '房間已滿' };
    const player = { token: randomToken(), name, seat };
    R.players.push(player);
    this.save();
    this.broadcast();
    return { token: player.token };
  }
  async alarm(){
    if (!this.room) return;
    if (!this.room.reset) return this.destroy('房間閒置太久，已自動關閉');
    this.room.reset = null;
    this.notice('放棄本局的表決逾時，遊戲繼續');
    this.save();
    this.broadcast();
  }
  async destroy(reason){
    this.room = null;
    for (const ws of this.ctx.getWebSockets()) this.drop(ws, reason);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
  drop(ws, reason){ try { ws.close(CLOSE_GONE, reason); } catch (e) {} }

  /* ---------- sockets ---------- */
  async fetch(request){
    // the token travels as a subprotocol: browsers cannot set headers on a WebSocket, and URLs end up in logs
    const token = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(s => s.trim())[1] || '';
    const [client, server] = Object.values(new WebSocketPair());
    const res = () => new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'werewolf' } });
    if (!this.room || !this.who(token)){
      server.accept();
      this.drop(server, this.room ? '你已不在這個房間' : '房間已關閉');
      return res();
    }
    this.ctx.acceptWebSocket(server, [token]);
    this.broadcast();
    return res();
  }
  who(token){
    if (!token) return null;
    if (token === this.room.host) return { host: true };
    const player = this.room.players.find(p => p.token === token);
    return player ? { player } : null;
  }
  async webSocketMessage(ws, raw){
    const me = this.room && this.who(this.ctx.getTags(ws)[0]);
    if (!me) return this.drop(ws, '你已不在這個房間');
    let msg;
    if (typeof raw !== 'string' || raw.length > 16384) return;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    const r = msg.t === 'reset' || msg.t === 'resetVote' ? this.onReset(me.host ? 0 : me.player.seat, msg) : me.host ? await this.onHost(msg) : this.onPlayer(me.player, msg);
    if (r === false || !this.room) return;       // nothing changed for anyone else
    if (typeof r === 'string') return ws.send(JSON.stringify({ t: 'error', error: r }));
    this.save();
    this.broadcast();
  }
  async webSocketClose(ws){ if (this.room) this.broadcast(ws); }
  async webSocketError(ws){ if (this.room) this.broadcast(ws); }

  /* ---------- helpers ---------- */
  seats(){ return Array.from({ length: this.room.config.n }, (_, i) => i + 1); }
  cleanSeats(list){ return Array.isArray(list) ? this.seats().filter(s => list.includes(s)) : []; }
  freeSeat(){
    const taken = new Set(this.room.players.map(p => p.seat));
    for (let s = 1; s <= this.room.config.n; s++) if (!taken.has(s)) return s;
    return 0;
  }
  kick(player, reason){
    const R = this.room;
    R.players = R.players.filter(p => p !== player);
    R.seen = R.seen.filter(s => s !== player.seat); // whoever takes the seat over has to look again
    for (const ws of this.ctx.getWebSockets(player.token)) this.drop(ws, reason);
    if (R.reset){ delete R.reset.votes[player.seat]; this.settleReset(); }
  }
  notice(text){
    for (const ws of this.ctx.getWebSockets()) try { ws.send(JSON.stringify({ t: 'notice', text })); } catch (e) {}
  }
  resetGame(){
    Object.assign(this.room, { deck: [], mixedSide: null, seen: [], election: null, sheriff: null, hostState: null, reset: null });
  }

  /* ---------- abandoning the game: anyone may ask, half of the room (moderator included) ends it ---------- */
  onReset(seat, msg){ // seat 0 is the moderator
    const R = this.room;
    if (R.phase !== 'play') return false;
    if (msg.t === 'reset'){
      if (R.reset) return '已經有人提出放棄本局，請直接表決';
      R.reset = { by: seat, votes: { [seat]: true }, until: Date.now() + RESET_TTL };
    } else {
      if (!R.reset) return '這次表決已經結束';
      R.reset.votes[seat] = !!msg.ok;
    }
    this.settleReset();
  }
  resetCount(){
    const votes = Object.values(this.room.reset.votes), total = this.room.players.length + 1;
    const yes = votes.filter(Boolean).length;
    return { yes, no: votes.length - yes, total, need: Math.ceil(total / 2) };
  }
  settleReset(){
    const c = this.resetCount();
    if (c.yes >= c.need){
      this.resetGame();
      this.room.phase = 'lobby';
      this.notice(`${c.yes} / ${c.total} 人同意放棄，本局已結束`);
    } else if (c.no > c.total - c.need){
      this.room.reset = null;
      this.notice('同意的人不到一半，遊戲繼續');
    }
  }

  /* ---------- moderator actions: return a string to refuse, false when nothing needs sending ---------- */
  async onHost(msg){
    const R = this.room;
    switch (msg.t){
      case 'config': {
        if (R.phase !== 'lobby') return '遊戲進行中不能修改配置';
        const c = cleanConfig(msg.config);
        if (!c) return '角色配置不正確';
        if (c.n < R.players.length) return `房間裡已經有 ${R.players.length} 位玩家，人數不能更少`;
        R.config = c;
        for (const p of R.players) if (p.seat > c.n) p.seat = this.freeSeat();
        return;
      }
      case 'kick': {
        const p = R.players.find(x => x.seat === msg.seat);
        if (!p) return false;
        this.kick(p, '上帝已將你移出房間');
        return;
      }
      case 'deal': {
        if (R.players.length !== R.config.n) return '玩家還沒到齊';
        if (R.phase === 'play') this.notice('上帝重新發牌了，請看新的身份');
        this.resetGame();
        R.deck = shuffle(Object.entries(R.config.roles).flatMap(([id, k]) => Array(k).fill(id)));
        R.mixedSide = R.deck.includes('mixed') ? (randomInt(2) ? 'wolf' : 'good') : null;
        R.phase = 'play';
        R.game++;
        return;
      }
      case 'lobby': if (R.phase === 'play') this.notice('上帝已結束本局'); this.resetGame(); R.phase = 'lobby'; return;
      case 'hostState': // script position and graveyard, kept so the moderator can reload the page
        if (R.phase !== 'play' || msg.game !== R.game) return false;
        R.hostState = msg.state;
        this.save();
        return false;
      case 'election': return this.onElection(msg.op, msg);
      case 'sheriff':
        if (R.phase !== 'play' || !R.config.sheriff) return false;
        if (msg.seat !== null && !(Number.isInteger(msg.seat) && msg.seat >= 1 && msg.seat <= R.config.n)) return false;
        R.sheriff = msg.seat;
        return;
      case 'close': await this.destroy('上帝已關閉房間'); return;
    }
    return false;
  }

  // signup -> speech (candidates may withdraw) -> vote -> result; a tie allows one more round
  // an exile vote uses the same object but starts at vote, with voters and candidates named by the moderator
  onElection(op, msg){
    const R = this.room;
    if (R.phase !== 'play') return '遊戲還沒開始';
    if (op === 'open' || op === 'openExile'){
      if (R.election && R.election.stage !== 'result') return '目前已經有投票在進行';
      const blank = { round: 1, signup: {}, ran: [], voters: [], cands: [], withdrawn: [], votes: {}, result: null };
      if (op === 'openExile'){
        const voters = this.cleanSeats(msg.voters), cands = this.cleanSeats(msg.cands);
        if (!voters.length || !cands.length) return '至少需要一位投票者和一位候選人';
        R.election = { ...blank, kind: 'exile', stage: 'vote', voters, cands };
        return;
      }
      if (!R.config.sheriff) return '這一局沒有警長競選';
      R.sheriff = null;
      R.election = { ...blank, kind: 'sheriff', stage: 'signup' };
      return;
    }
    const E = R.election;
    if (!E) return false;
    const end = result => {
      E.stage = 'result';
      E.result = { elected: null, tied: [], ...result };
      if (E.kind === 'sheriff') R.sheriff = E.result.elected;
    };
    if (op === 'cancel'){ R.election = null; return; }
    if (op === 'closeSignup' && E.stage === 'signup'){
      E.ran = Object.keys(E.signup).filter(s => E.signup[s]).map(Number).sort((a, b) => a - b);
      E.cands = [...E.ran];
      E.voters = this.seats().filter(s => !E.ran.includes(s));
      if (E.cands.length) E.stage = 'speech'; else end({ why: 'nobody' });
      return;
    }
    if (op === 'startVote' && E.stage === 'speech'){
      E.votes = {};
      if (!E.cands.length) end({ why: 'nobody' });
      else if (E.cands.length === 1) end({ why: 'solo', elected: E.cands[0] });
      else if (!E.voters.length) end({ why: 'novoters' });
      else E.stage = 'vote';
      return;
    }
    if (op === 'closeVote' && E.stage === 'vote'){
      const count = Object.fromEntries(E.cands.map(s => [s, 0]));
      const heavy = E.kind === 'exile' ? R.sheriff : null; // the sheriff's exile vote counts 1.5
      for (const [from, to] of Object.entries(E.votes)) if (to) count[to] += +from === heavy ? 1.5 : 1;
      const top = Math.max(...Object.values(count));
      const lead = E.cands.filter(s => count[s] === top);
      if (top === 0) end({ why: 'novotes', count });
      else if (lead.length === 1) end({ why: 'vote', elected: lead[0], count, heavy });
      else end({ why: 'tie', tied: lead, count, heavy });
      return;
    }
    if (op === 'revote' && E.stage === 'result' && E.result.tied.length && E.round === 1){
      if (E.kind === 'exile'){ // tied players do not vote in the second round, unless nobody else could
        const rest = E.voters.filter(s => !E.result.tied.includes(s));
        if (rest.length) E.voters = rest;
      }
      Object.assign(E, { stage: 'speech', round: 2, cands: E.result.tied, votes: {}, result: null });
      return;
    }
    return false;
  }

  /* ---------- player actions ---------- */
  onPlayer(me, msg){
    const R = this.room, E = R.election;
    switch (msg.t){
      case 'seat':
        if (R.phase !== 'lobby') return '遊戲進行中不能換座位';
        if (!Number.isInteger(msg.seat) || msg.seat < 1 || msg.seat > R.config.n) return false;
        if (R.players.some(p => p.seat === msg.seat)) return '這個座位已經有人了';
        me.seat = msg.seat;
        return;
      case 'seen':
        if (R.phase !== 'play' || msg.game !== R.game || R.seen.includes(me.seat)) return false;
        R.seen.push(me.seat);
        return;
      case 'signup':
        if (!E || E.stage !== 'signup') return '現在不是上警報名時間';
        E.signup[me.seat] = !!msg.run;
        return;
      case 'withdraw':
        if (!E || E.kind !== 'sheriff' || E.stage !== 'speech' || !E.cands.includes(me.seat)) return '現在不能退水';
        E.cands = E.cands.filter(s => s !== me.seat);
        E.withdrawn.push(me.seat);
        return;
      case 'vote':
        if (!E || E.stage !== 'vote') return '現在不是投票時間';
        if (!E.voters.includes(me.seat)) return E.kind === 'sheriff' ? '上警玩家沒有投票權' : '你這次沒有投票權';
        if (msg.to !== 0 && !E.cands.includes(msg.to)) return false;
        E.votes[me.seat] = msg.to; // 0 = abstain; may be changed until the vote closes
        return;
      case 'leave': this.kick(me, '你已離開房間'); return;
    }
    return false;
  }

  /* ---------- what each side gets to see ---------- */
  broadcast(closing = null){
    const R = this.room;
    const live = this.ctx.getWebSockets().filter(ws => ws !== closing && ws.readyState === WebSocket.OPEN);
    const online = new Set(live.map(ws => this.ctx.getTags(ws)[0]));
    const base = {
      t: 'state', pin: R.pin, phase: R.phase, game: R.game, config: R.config, sheriff: R.sheriff,
      hostOnline: online.has(R.host),
      reset: R.reset ? { by: R.reset.by, ...this.resetCount() } : null,
      players: R.players.map(p => ({ seat: p.seat, name: p.name, online: online.has(p.token) })).sort((a, b) => a.seat - b.seat),
    };
    for (const ws of live){
      const me = this.who(this.ctx.getTags(ws)[0]);
      if (!me) continue;
      if (base.reset) base.reset.mine = R.reset.votes[me.host ? 0 : me.player.seat] ?? null;
      const view = me.host
        ? { ...base, host: true, password: R.password, deck: R.deck, mixedSide: R.mixedSide, seen: R.seen, hostState: R.hostState, election: this.electionView(null) }
        : { ...base, me: { seat: me.player.seat, name: me.player.name, role: R.deck[me.player.seat - 1] || null, seen: R.seen.includes(me.player.seat) }, election: this.electionView(me.player.seat) };
      try { ws.send(JSON.stringify(view)); } catch (e) {}
    }
  }
  electionView(seat){
    const E = this.room.election;
    if (!E) return null;
    const v = { kind: E.kind, stage: E.stage, round: E.round, cands: E.cands, withdrawn: E.withdrawn, voters: E.voters, answered: Object.keys(E.signup).map(Number), voted: Object.keys(E.votes).map(Number) };
    if (E.stage === 'result') Object.assign(v, { result: E.result, votes: E.votes }); // ballots stay secret until the vote closes
    if (seat === null) v.runners = Object.keys(E.signup).filter(s => E.signup[s]).map(Number);
    else Object.assign(v, { mySignup: E.signup[seat] ?? null, myVote: E.votes[seat] ?? null });
    return v;
  }
}
