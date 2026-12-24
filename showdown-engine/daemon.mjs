import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toID, loadVault, parsePaste, packTeam, addSquadToVault } from './lib/teams.mjs';
import { BattleRoomState } from './lib/battle-state.mjs';
import { getCalcMeta, calcMatchup } from './lib/calcdex.mjs';
import { chooseBestAction } from './lib/battle-ai.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VAULT_DIR = path.join(__dirname, 'teams');
const WIRE_LOG = path.join(__dirname, 'wire.log');
const STATE_FILE = path.join(__dirname, 'state.json');
const HISTORY_FILE = path.join(__dirname, 'history.json');
const USER_TEAM_FILE = path.join(__dirname, 'user-team.json');
const CREDS_FILE = path.join(__dirname, 'credentials.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

function loadLocalCreds() {
  try {
    if (fs.existsSync(CREDS_FILE)) {
      return JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8'));
    }
  } catch {
    // ignore
  }
  return {};
}
const LOCAL_CREDS = loadLocalCreds();

function loadHistory() {
  try {
    if (!fs.existsSync(HISTORY_FILE)) return { tips: [], matches: [] };
    const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return {
      tips: Array.isArray(data.tips) ? data.tips : [],
      matches: Array.isArray(data.matches) ? data.matches : [],
    };
  } catch {
    return { tips: [], matches: [] };
  }
}

function saveHistory(data) {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(data, null, 2) + '\n');
  } catch {
    // ignore
  }
}

function wireLog(dir, text) {
  try {
    const clean = text.startsWith('|formats|') ? '|formats|<omitted>' : text.slice(0, 600).replace(/\n/g, '\\n');
    fs.appendFileSync(WIRE_LOG, `${new Date().toISOString()} [${dir}] ${clean}\n`);
  } catch {
    // ignore
  }
}

const CONFIG = {
  wsUrl: process.env.SHOWDOWN_WS_URL || 'wss://sim3.psim.us/showdown/websocket',
  loginUrl: process.env.SHOWDOWN_LOGIN_URL || 'https://play.pokemonshowdown.com/~~showdown/action.php',
  username: process.env.SHOWDOWN_USER || LOCAL_CREDS.username || 'SimonCingus',
  password: process.env.SHOWDOWN_PASS || LOCAL_CREDS.password || '',
  allowedOpponent: toID(process.env.SHOWDOWN_OPPONENT || LOCAL_CREDS.allowedOpponent || 'hopintherobot'),
  controlHost: process.env.SHOWDOWN_CONTROL_HOST || '0.0.0.0',
  controlPort: parseInt(process.env.SHOWDOWN_CONTROL_PORT || '8787', 10),
};

class ShowdownDaemon {
  constructor() {
    this.ws = null;
    this.connected = false;
    this.loggedIn = false;
    this.currentUsername = '';
    this.challstr = '';
    this.reconnectTimer = null;

    this.autoAccept = true;
    // pilotMode: 'local-ai' (zero LLM usage) | 'manual' (Gem / flash subagent via CLI)
    this.pilotMode = 'local-ai';
    // mode: 'latest' | 'random-older' | 'specific'
    this.teamSelection = { mode: 'random-older', teamId: null };
    this.loadPrefs();
    this.lastAcceptedTeam = null;
    this.lastAcceptedAt = {};

    this.pendingChallenges = {};
    this.rooms = new Map(); // roomId -> BattleRoomState
    this.latestRoomId = null;
    this.autoPilotTimers = new Map();
    this.autoPilotMeta = new Map(); // roomId -> { lastRqid, lastSwitchTurn }

    this.eventSeq = 1;
    this.recentEvents = [];
    this.waiters = new Set();
    this.vtmQueue = []; // [{ resolve, timer }]
  }

  loadPrefs() {
    try {
      if (!fs.existsSync(STATE_FILE)) return;
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (typeof saved.autoAccept === 'boolean') this.autoAccept = saved.autoAccept;
      if (saved.pilotMode === 'local-ai' || saved.pilotMode === 'manual') {
        this.pilotMode = saved.pilotMode;
      }
      if (saved.teamSelection && saved.teamSelection.mode) {
        this.teamSelection = {
          mode: saved.teamSelection.mode,
          teamId: saved.teamSelection.teamId || null,
        };
      }
    } catch {
      // ignore corrupted state file
    }
  }

  savePrefs() {
    try {
      fs.writeFileSync(
        STATE_FILE,
        JSON.stringify(
          {
            autoAccept: this.autoAccept,
            pilotMode: this.pilotMode,
            teamSelection: this.teamSelection,
            updatedAt: new Date().toISOString(),
          },
          null,
          2
        ) + '\n'
      );
    } catch {
      // ignore
    }
  }

  pushEvent(type, payload = {}) {
    this.eventSeq += 1;
    const evt = { seq: this.eventSeq, ts: new Date().toISOString(), type, ...payload };
    this.recentEvents.push(evt);
    if (this.recentEvents.length > 100) this.recentEvents.shift();
    console.log(`[EVENT #${evt.seq}] ${type}`, JSON.stringify(payload));
    this.wakeWaiters();
    return evt;
  }

  wakeWaiters() {
    for (const w of [...this.waiters]) {
      if (w.check()) {
        this.waiters.delete(w);
      }
    }
  }

  connect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (!this.watchdogTimer) {
      this.lastWatchdogTick = Date.now();
      this.watchdogTimer = setInterval(() => this.runWatchdog(), 3000);
    }
    console.log(`[WS] Connecting to ${CONFIG.wsUrl} ...`);
    const ws = new WebSocket(CONFIG.wsUrl);
    this.ws = ws;
    this.connected = false;
    this.loggedIn = false;
    this.lastProbeAt = 0;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.lastFrameAt = Date.now();
      console.log('[WS] Connected');
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      this.lastFrameAt = Date.now();
      this.lastProbeAt = 0;
      const text = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
      this.handleFrame(text);
    });

    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      console.log(`[WS] Disconnected (code=${event.code})`);
      this.connected = false;
      this.loggedIn = false;
      this.scheduleReconnect();
    });

    ws.addEventListener('error', (err) => {
      if (this.ws !== ws) return;
      console.error('[WS] Error:', err?.message || err);
    });
  }

  forceReconnect(reason = 'manual') {
    console.log(`[WS] Force reconnecting (${reason}) ...`);
    const old = this.ws;
    this.ws = null;
    this.connected = false;
    this.loggedIn = false;
    this.pendingChallenges = {};
    try {
      if (old) old.close();
    } catch {
      // ignore
    }
    this.connect();
  }

  runWatchdog() {
    const now = Date.now();
    const gap = now - (this.lastWatchdogTick || now);
    this.lastWatchdogTick = now;
    if (gap > 15000) {
      this.forceReconnect(`VM wake after ${Math.round(gap / 1000)}s pause`);
      return;
    }
    if (this.connected && now - (this.lastFrameAt || 0) > 25000) {
      if (!this.lastProbeAt) {
        try {
          this.lastProbeAt = now;
          this.send(`/cmd userdetails ${toID(CONFIG.username)}`);
        } catch {
          this.forceReconnect('send probe failed');
        }
      } else if (now - this.lastProbeAt > 8000) {
        this.forceReconnect('probe timeout');
      }
    }
  }

  ensureFreshLogin(force = false, timeoutMs = 8000) {
    if (force || !this.connected || !this.loggedIn) {
      this.forceReconnect(force ? 'API /reconnect' : 'not logged in');
    }
    return new Promise((resolve, reject) => {
      if (this.connected && this.loggedIn) return resolve(true);
      const waiter = {
        check: () => {
          if (this.connected && this.loggedIn) {
            clearTimeout(timer);
            resolve(true);
            return true;
          }
          return false;
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error('Timed out waiting for Showdown login'));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 1500);
  }

  send(command, roomId = '') {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not connected');
    }
    const frame = `${roomId}|${command}`;
    wireLog('SEND', frame.startsWith('|/trn ') ? '|/trn <redacted>' : frame);
    this.ws.send(frame);
  }

  handleFrame(frameText) {
    if (!frameText) return;
    wireLog('RECV', frameText);
    const lines = frameText.replace(/\r/g, '').split('\n');
    let roomId = '';
    let startIdx = 0;
    if (lines[0] && lines[0].startsWith('>')) {
      roomId = lines[0].slice(1).trim();
      startIdx = 1;
    }

    if (roomId && roomId.startsWith('battle-')) {
      let room = this.rooms.get(roomId);
      const isNewRoom = !room;
      if (!room) {
        room = new BattleRoomState(roomId, CONFIG.username);
        this.rooms.set(roomId, room);
        this.latestRoomId = roomId;
      }

      let sawActionableOrEnd = false;
      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        if (line === '|deinit') {
          break;
        }
        const res = room.handleLine(line);
        if (res && (res.type === 'request' || res.type === 'choice_error' || res.type === 'end')) {
          sawActionableOrEnd = true;
        }
      }

      if (room.ended && !room.recordedInHistory && room.turn >= 1) {
        room.recordedInHistory = true;
        this.recordCompletedBattle(room);
        if (this.pilotMode === 'local-ai') {
          try {
            this.send('gg! (played by Local Calc-AI)', roomId);
          } catch {
            // ignore
          }
        }
      }

      if (isNewRoom) {
        if (room.ended && !room.endedSeq) room.endedSeq = this.eventSeq + 1;
        this.pushEvent('battle_joined', {
          roomId,
          format: room.format,
          players: room.players,
          teamUsed: this.lastAcceptedTeam ? { id: this.lastAcceptedTeam.id, name: this.lastAcceptedTeam.name } : null,
        });
      } else if (sawActionableOrEnd) {
        if (room.ended && !room.endedSeq) room.endedSeq = this.eventSeq + 1;
        this.pushEvent('battle_update', {
          roomId,
          turn: room.turn,
          phase: room.getPhase(),
          ended: room.ended,
          winner: room.winner,
        });
      } else {
        this.wakeWaiters();
      }

      if (this.pilotMode === 'local-ai' && !room.ended && room.needsAction()) {
        this.scheduleAutoPilot(room);
      }
      return;
    }

    // Global / lobby lines
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      if (!line || !line.startsWith('|')) continue;
      const parts = line.split('|');
      const cmd = parts[1];

      if (cmd === 'challstr') {
        this.challstr = parts.slice(2).join('|');
        this.login().catch((err) => console.error('[LOGIN] Failed:', err));
      } else if (cmd === 'updateuser') {
        const rawName = (parts[2] || '').trim();
        const named = parts[3] === '1';
        const wasLoggedIn = this.loggedIn;
        this.currentUsername = rawName;
        this.loggedIn = named && toID(rawName) === toID(CONFIG.username);
        if (this.loggedIn) {
          this.pushEvent('logged_in', { username: rawName });
        } else if (wasLoggedIn && this.challstr) {
          this.pushEvent('logged_out', { username: rawName });
          this.login().catch((err) => console.error('[RE-LOGIN] Failed:', err));
        }
      } else if (cmd === 'updatesearch') {
        try {
          const data = JSON.parse(parts.slice(2).join('|'));
          if (data && data.games) {
            for (const bRoom of Object.keys(data.games)) {
              if (bRoom.startsWith('battle-') && !this.rooms.has(bRoom)) {
                console.log(`[AUTO-JOIN] Rejoining active battle ${bRoom}`);
                this.send(`/join ${bRoom}`);
              }
            }
          }
        } catch {
          // ignore
        }
      } else if (cmd === 'updatechallenges') {
        try {
          const data = JSON.parse(parts.slice(2).join('|'));
          this.pendingChallenges = data?.challengesFrom || {};
          this.handleChallenges(this.pendingChallenges);
        } catch (err) {
          console.error('[CHALLENGES] Parse error:', err);
        }
      } else if (cmd === 'popup') {
        const popupText = parts.slice(2).join('\n').replace(/\|\|/g, '\n');
        console.log(`[POPUP] ${popupText}`);
        if (this.vtmQueue.length > 0 && /team|valid|rejected|format|stat|move|ability|item/i.test(popupText)) {
          const item = this.vtmQueue.shift();
          clearTimeout(item.timer);
          item.resolve({
            valid: /is valid for/i.test(popupText),
            message: popupText,
          });
        } else {
          this.pushEvent('popup', { message: popupText });
        }
      } else if (cmd === 'pm') {
        const from = (parts[2] || '').trim();
        const to = (parts[3] || '').trim();
        const message = parts.slice(4).join('|');
        if (message === '/challenge' || message.startsWith('/challenge ')) {
          const rest = message.slice('/challenge'.length).trim();
          const splitChallenge = rest.split('|');
          const rawFormat = (splitChallenge[0] || '').trim();
          const teamFormat = (splitChallenge[1] || '').trim();
          const fromId = toID(from);
          const ourId = toID(this.currentUsername || CONFIG.username);
          if (fromId && fromId !== ourId) {
            if (!rawFormat) {
              delete this.pendingChallenges[fromId];
              this.pushEvent('challenge_cancelled', { from });
            } else {
              const preferredFormat = this.pickTeamForFormat(rawFormat) ? rawFormat : (teamFormat || rawFormat);
              this.pendingChallenges[fromId] = preferredFormat;
              this.handleChallenges({ [fromId]: preferredFormat });
            }
          }
        } else if (message) {
          this.pushEvent('pm', { from, to, message });
        }
      }
    }
  }

  async login() {
    if (!this.challstr) return;
    console.log(`[LOGIN] Authenticating as ${CONFIG.username} ...`);
    const body = new URLSearchParams({
      act: 'login',
      name: CONFIG.username,
      pass: CONFIG.password,
      challstr: this.challstr,
    });

    const resp = await fetch(CONFIG.loginUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) ShowdownEngine/1.0',
      },
      body: body.toString(),
    });
    const raw = await resp.text();
    const jsonText = raw.startsWith(']') ? raw.slice(1) : raw;
    const data = JSON.parse(jsonText);
    if (!data?.assertion || data.assertion.startsWith(';;')) {
      throw new Error(`Login rejected: ${raw.slice(0, 200)}`);
    }
    this.send(`/trn ${CONFIG.username},0,${data.assertion}`);
  }

  pickTeamForFormat(formatId) {
    const baseRaw = String(formatId || '').split('@@@')[0];
    const fmt = toID(baseRaw);
    const vault = loadVault(VAULT_DIR);
    const matching = vault.teams.filter((t) => toID(t.format) === fmt);
    if (!matching.length) return null;

    if (this.teamSelection.mode === 'specific' && this.teamSelection.teamId) {
      const exact = matching.find((t) => t.id === this.teamSelection.teamId || toID(t.name) === toID(this.teamSelection.teamId));
      if (exact) return exact;
    }

    if (this.teamSelection.mode === 'random-older') {
      const pool = matching.length > 1 ? matching.slice(0, -1) : matching;
      return pool[Math.floor(Math.random() * pool.length)];
    }

    // Default: 'latest'
    return matching[matching.length - 1];
  }

  handleChallenges(challengesFrom) {
    for (const [challenger, format] of Object.entries(challengesFrom)) {
      const challengerId = toID(challenger);
      if (!challengerId || !format) continue;
      if (Date.now() - (this.lastAcceptedAt[challengerId] || 0) < 3000) continue;
      this.pushEvent('challenge_received', { from: challenger, format });

      if (!this.autoAccept) continue;
      if (CONFIG.allowedOpponent && challengerId !== CONFIG.allowedOpponent) {
        console.log(`[CHALLENGES] Ignoring challenge from non-target user ${challenger}`);
        continue;
      }
      this.lastAcceptedAt[challengerId] = Date.now();

      const baseFmtId = toID(String(format).split('@@@')[0]);
      const isRandomFormat =
        baseFmtId.includes('random') ||
        baseFmtId.includes('challengecup') ||
        (baseFmtId.includes('hackmons') && baseFmtId.includes('cup'));
      if (isRandomFormat) {
        this.lastAcceptedTeam = null;
        this.send('/utm null');
        this.send(`/accept ${challengerId}`);
        delete this.pendingChallenges[challengerId];
        this.pushEvent('challenge_accepted', { from: challenger, format, team: null });
        continue;
      }

      const team = this.pickTeamForFormat(baseFmtId);
      if (!team) {
        this.pushEvent('challenge_needs_team', {
          from: challenger,
          format,
          reason: `No vaulted team yet for format ${format}`,
        });
        continue;
      }

      this.lastAcceptedTeam = team;
      this.send(`/utm ${team.packed}`);
      this.send(`/accept ${challengerId}`);
      delete this.pendingChallenges[challengerId];
      this.pushEvent('challenge_accepted', {
        from: challenger,
        format,
        team: { id: team.id, name: team.name, pokemon: team.pokemon },
      });
    }
  }

  validatePackedTeam(packed, format) {
    return new Promise((resolve, reject) => {
      if (!this.connected) return reject(new Error('WebSocket not connected'));
      const timer = setTimeout(() => {
        const idx = this.vtmQueue.findIndex((x) => x.timer === timer);
        if (idx >= 0) this.vtmQueue.splice(idx, 1);
        reject(new Error(`Timed out waiting for /vtm response for ${format}`));
      }, 8000);
      this.vtmQueue.push({ resolve, timer });
      this.send(`/utm ${packed}`);
      this.send(`/vtm ${toID(format)}`);
    });
  }

  getTargetRoom(roomId) {
    if (roomId && this.rooms.has(roomId)) return this.rooms.get(roomId);
    // Prefer an active un-ended room needing action, else un-ended room, else latest
    const all = [...this.rooms.values()];
    const actionable = all.find((r) => !r.ended && r.needsAction());
    if (actionable) return actionable;
    const live = all.reverse().find((r) => !r.ended);
    if (live) return live;
    if (this.latestRoomId && this.rooms.has(this.latestRoomId)) {
      return this.rooms.get(this.latestRoomId);
    }
    return null;
  }

  waitForDecision({ roomId = '', sinceSeq = 0, timeoutMs = 120000 } = {}) {
    const baselineSeq = sinceSeq || this.eventSeq;
    return new Promise((resolve) => {
      const checkNow = () => {
        const room = this.getTargetRoom(roomId);
        if (room) {
          if (room.needsAction()) {
            resolve({ reason: 'action_required', seq: this.eventSeq, battle: room.toSummary() });
            return true;
          }
          if (room.ended && (roomId ? true : (room.endedSeq || 0) > baselineSeq)) {
            resolve({ reason: 'battle_ended', seq: this.eventSeq, battle: room.toSummary() });
            return true;
          }
        }
        const unmetTeamEvt = this.recentEvents.find(
          (e) => e.seq > baselineSeq && e.type === 'challenge_needs_team'
        );
        if (unmetTeamEvt) {
          resolve({ reason: 'challenge_needs_team', seq: this.eventSeq, event: unmetTeamEvt });
          return true;
        }
        return false;
      };

      if (checkNow()) return;

      const waiter = {
        check: () => {
          const done = checkNow();
          if (done) clearTimeout(timer);
          return done;
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        const room = this.getTargetRoom(roomId);
        resolve({
          reason: 'timeout',
          seq: this.eventSeq,
          battle: room ? room.toSummary() : null,
        });
      }, timeoutMs);

      this.waiters.add(waiter);
    });
  }

  scheduleAutoPilot(room) {
    if (!room || room.ended || !room.needsAction()) return;
    const rqid = room.lastRequest?.rqid;
    const meta = this.autoPilotMeta.get(room.roomId) || { lastRqid: null, lastSwitchTurn: -99, retries: 0 };

    // Avoid duplicate timers for the same rqid unless recovering from choice_error
    if (this.autoPilotTimers.has(room.roomId)) return;
    if (meta.lastRqid === rqid && !room.lastError) return;

    const delayMs = room.lastError ? 350 : 750;
    const timer = setTimeout(() => {
      this.autoPilotTimers.delete(room.roomId);
      if (this.pilotMode !== 'local-ai' || room.ended || !room.needsAction()) return;

      const curRqid = room.lastRequest?.rqid;
      const summary = room.toSummary();
      let choice = 'default';
      let reason = 'fallback';
      let isSwitch = false;

      if (room.lastError && meta.lastRqid === curRqid) {
        // Previous choice rejected — send safe default
        choice = 'default';
        reason = `fallback after error: ${room.lastError}`;
      } else {
        const decision = chooseBestAction(summary, {
          teamSets: this.lastAcceptedTeam?.sets || [],
          lastSwitchTurn: meta.lastSwitchTurn,
        });
        if (decision?.choice) {
          choice = decision.choice;
          reason = decision.reason || '';
          isSwitch = Boolean(decision.isSwitch);
        }
      }

      meta.lastRqid = curRqid;
      if (isSwitch) meta.lastSwitchTurn = room.turn;
      this.autoPilotMeta.set(room.roomId, meta);

      try {
        room.markChoiceSent(choice);
        const cmd = curRqid !== undefined && curRqid !== null ? `/choose ${choice}|${curRqid}` : `/choose ${choice}`;
        this.send(cmd, room.roomId);
        console.log(`[AUTO-PILOT] ${room.roomId} T${room.turn} (${summary.phase}): ${choice} — ${reason}`);
      } catch (err) {
        console.error('[AUTO-PILOT] Send failed:', err?.message || err);
      }
    }, delayMs);

    this.autoPilotTimers.set(room.roomId, timer);
  }

  recordCompletedBattle(room) {
    try {
      const history = loadHistory();
      if (history.matches.some((m) => m.roomId && m.roomId === room.roomId)) return;

      const summary = room.toSummary();
      const ourAlive = summary.ourTeam.filter((p) => !String(p.condition || '').endsWith('fnt')).length;
      const oppPreview = summary.preview.opponent || [];
      const oppFainted = summary.oppRevealed.filter((p) => p.fainted).length;
      const oppAlive = Math.max(0, (oppPreview.length || 6) - oppFainted);
      const isForfeit = ourAlive > 0 && oppAlive > 0;
      const score = `${ourAlive}–${oppAlive}${isForfeit ? ' (forfeit)' : ''}`;

      const maxNum = history.matches.reduce((mx, m) => Math.max(mx, Number(m.gameNumber) || 0), 0);
      const fmtId = toID(room.format || 'gen9championsnationaldex');
      const teamUsed = this.lastAcceptedTeam;
      const pilotTag = this.pilotMode === 'local-ai' ? ' [Local Calc-AI]' : '';

      const entry = {
        gameNumber: maxNum + 1,
        roomId: room.roomId,
        date: new Date().toISOString().slice(0, 10),
        format: fmtId || 'gen9championsnationaldex',
        ourTeamId: teamUsed?.id || null,
        ourTeamName: teamUsed?.name || (summary.preview.ours || []).slice(0, 2).join(' / ') || 'SimonCingus Squad',
        opponentTeam: oppPreview.length ? oppPreview : summary.oppRevealed.map((p) => p.species),
        winner: room.winner || (room.tie ? 'Tie' : 'Unknown'),
        score,
        turns: room.turn,
        summary: `Completed in ${room.turn} turns (${score})${pilotTag}. ${room.winner ? `${room.winner} won the battle.` : 'Ended in a tie.'}`,
        tip: 'Auto-logged live from Showdown — ask Gem in chat for a full turn-by-turn breakdown and custom coaching tip!',
      };
      history.matches.unshift(entry);
      saveHistory(history);
    } catch (err) {
      console.error('[HISTORY] Failed to record battle:', err);
    }
  }
}

const daemon = new ShowdownDaemon();
daemon.connect();

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj, null, 2) + '\n');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${CONFIG.controlPort}`);

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const htmlPath = path.join(PUBLIC_DIR, 'index.html');
      if (!fs.existsSync(htmlPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('UI not built yet.');
      }
      const html = fs.readFileSync(htmlPath, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      return res.end(html);
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      const vault = loadVault(VAULT_DIR);
      return sendJson(res, 200, {
        connected: daemon.connected,
        loggedIn: daemon.loggedIn,
        username: daemon.currentUsername || CONFIG.username,
        allowedOpponent: CONFIG.allowedOpponent,
        autoAccept: daemon.autoAccept,
        pilotMode: daemon.pilotMode,
        teamSelection: daemon.teamSelection,
        lastAcceptedTeam: daemon.lastAcceptedTeam
          ? { id: daemon.lastAcceptedTeam.id, name: daemon.lastAcceptedTeam.name, pokemon: daemon.lastAcceptedTeam.pokemon }
          : null,
        pendingChallenges: daemon.pendingChallenges,
        vaultSummary: {
          totalTeams: vault.teams.length,
          championsUniqueSpeciesCount: vault.championsUsedSpecies.length,
        },
        activeBattles: [...daemon.rooms.values()].map((r) => ({
          roomId: r.roomId,
          format: r.format,
          turn: r.turn,
          phase: r.getPhase(),
          ended: r.ended,
          winner: r.winner,
          players: r.players,
        })),
        eventSeq: daemon.eventSeq,
      });
    }

    if (req.method === 'GET' && url.pathname === '/teams') {
      const vault = loadVault(VAULT_DIR);
      return sendJson(res, 200, {
        teamSelection: daemon.teamSelection,
        championsUniqueSpeciesCount: vault.championsUsedSpecies.length,
        championsUsedSpecies: vault.championsUsedSpecies,
        teams: vault.teams.map((t) => ({
          id: t.id,
          squadNumber: t.squadNumber,
          name: t.name,
          format: t.format,
          pokemon: t.pokemon,
          sets: t.sets,
          paste: t.paste,
        })),
      });
    }

    if (req.method === 'POST' && url.pathname === '/config') {
      const body = await readJsonBody(req);
      if (typeof body.autoAccept === 'boolean') daemon.autoAccept = body.autoAccept;
      if (body.pilotMode === 'local-ai' || body.pilotMode === 'manual') {
        daemon.pilotMode = body.pilotMode;
      }
      if (body.mode) {
        daemon.teamSelection = {
          mode: body.mode,
          teamId: body.teamId || null,
        };
      }
      daemon.savePrefs();
      // If a challenge is already waiting right now and autoAccept is on, accept it immediately!
      if (daemon.autoAccept && Object.keys(daemon.pendingChallenges).length > 0) {
        daemon.handleChallenges(daemon.pendingChallenges);
      }
      // If switched to local-ai mid-battle, immediately take over any pending turn!
      if (daemon.pilotMode === 'local-ai') {
        for (const r of daemon.rooms.values()) {
          if (!r.ended && r.needsAction()) daemon.scheduleAutoPilot(r);
        }
      }
      return sendJson(res, 200, {
        ok: true,
        autoAccept: daemon.autoAccept,
        pilotMode: daemon.pilotMode,
        teamSelection: daemon.teamSelection,
      });
    }

    if (req.method === 'POST' && url.pathname === '/validate') {
      const body = await readJsonBody(req);
      let packed = body.packed;
      let format = body.format || 'gen9championsnationaldex';
      let label = body.teamId || 'custom';
      if (body.teamId) {
        const vault = loadVault(VAULT_DIR);
        const found = vault.teams.find(
          (t) => t.id === body.teamId || toID(t.name) === toID(body.teamId)
        );
        if (!found) return sendJson(res, 404, { error: `Unknown teamId: ${body.teamId}` });
        packed = found.packed;
        format = body.format || found.format;
        label = found.id;
      } else if (body.paste) {
        packed = packTeam(parsePaste(body.paste));
      }
      const result = await daemon.validatePackedTeam(packed, format);
      return sendJson(res, 200, { team: label, format, ...result });
    }

    if (req.method === 'POST' && url.pathname === '/add-team') {
      const body = await readJsonBody(req);
      const format = body.format || 'gen9championsnationaldex';
      const packed = packTeam(parsePaste(body.paste));
      const check = await daemon.validatePackedTeam(packed, format);
      if (!check.valid) {
        return sendJson(res, 400, { ok: false, validated: false, message: check.message });
      }
      const saved = addSquadToVault(VAULT_DIR, {
        id: body.id,
        name: body.name,
        format,
        paste: body.paste,
        requireUniqueChampions: body.requireUniqueChampions !== false,
      });
      if (body.select !== false) {
        daemon.teamSelection = { mode: 'specific', teamId: saved.id };
        daemon.savePrefs();
      }
      return sendJson(res, 200, {
        ok: true,
        validated: true,
        message: check.message,
        team: { id: saved.id, squadNumber: saved.squadNumber, name: saved.name, format: saved.format, pokemon: saved.pokemon },
        teamSelection: daemon.teamSelection,
      });
    }

    if (req.method === 'GET' && url.pathname === '/state') {
      const room = daemon.getTargetRoom(url.searchParams.get('room') || '');
      if (!room) return sendJson(res, 404, { error: 'No active battle room' });
      return sendJson(res, 200, { seq: daemon.eventSeq, battle: room.toSummary() });
    }

    if (req.method === 'GET' && url.pathname === '/wait') {
      const roomId = url.searchParams.get('room') || '';
      const sinceSeq = parseInt(url.searchParams.get('sinceSeq') || '0', 10) || 0;
      const timeoutMs = Math.min(
        300000,
        Math.max(1000, parseInt(url.searchParams.get('timeoutMs') || '120000', 10))
      );
      const out = await daemon.waitForDecision({ roomId, sinceSeq, timeoutMs });
      return sendJson(res, 200, out);
    }

    if (req.method === 'POST' && url.pathname === '/act') {
      const body = await readJsonBody(req);
      const room = daemon.getTargetRoom(body.roomId || '');
      if (!room) return sendJson(res, 404, { error: 'No active battle room' });
      const choice = String(body.choice || '').trim();
      if (!choice) return sendJson(res, 400, { error: 'Missing choice (e.g. "team 123456", "move 1", "move 2 mega", "switch 3")' });

      const rqid = room.lastRequest?.rqid;
      const sinceSeq = daemon.eventSeq;
      room.markChoiceSent(choice);
      const cmd = rqid !== undefined && rqid !== null ? `/choose ${choice}|${rqid}` : `/choose ${choice}`;
      daemon.send(cmd, room.roomId);

      if (body.chat) {
        daemon.send(String(body.chat), room.roomId);
      }

      if (body.waitNext === false) {
        return sendJson(res, 200, { ok: true, sent: cmd, roomId: room.roomId, seq: daemon.eventSeq });
      }
      const timeoutMs = Math.min(300000, Math.max(1000, parseInt(body.timeoutMs || '120000', 10)));
      const out = await daemon.waitForDecision({ roomId: room.roomId, sinceSeq, timeoutMs });
      return sendJson(res, 200, { ok: true, sent: cmd, ...out });
    }

    if (req.method === 'POST' && url.pathname === '/chat') {
      const body = await readJsonBody(req);
      const room = daemon.getTargetRoom(body.roomId || '');
      if (!room) return sendJson(res, 404, { error: 'No active battle room' });
      daemon.send(String(body.message || ''), room.roomId);
      return sendJson(res, 200, { ok: true, roomId: room.roomId });
    }

    if (req.method === 'POST' && url.pathname === '/reconnect') {
      await daemon.ensureFreshLogin(true, 8000);
      return sendJson(res, 200, {
        ok: true,
        connected: daemon.connected,
        loggedIn: daemon.loggedIn,
        username: daemon.currentUsername,
      });
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      return sendJson(res, 200, { eventSeq: daemon.eventSeq, events: daemon.recentEvents });
    }

    if (req.method === 'GET' && url.pathname === '/history') {
      const history = loadHistory();
      const completed = history.matches.filter((m) => m.winner === 'SimonCingus' || m.winner === 'hopintherobot');
      const userWins = completed.filter((m) => m.winner === 'hopintherobot').length;
      const simonWins = completed.filter((m) => m.winner === 'SimonCingus').length;
      return sendJson(res, 200, {
        stats: {
          totalMatches: history.matches.length,
          completedMatches: completed.length,
          userWins,
          simonWins,
        },
        tips: history.tips,
        matches: history.matches,
      });
    }

    if (req.method === 'POST' && url.pathname === '/history/note') {
      const body = await readJsonBody(req);
      const history = loadHistory();
      const target = history.matches.find(
        (m) => (body.roomId && m.roomId === body.roomId) || (body.gameNumber && m.gameNumber === body.gameNumber)
      );
      if (!target) return sendJson(res, 404, { error: 'Match not found' });
      if (body.summary) target.summary = String(body.summary);
      if (body.tip) target.tip = String(body.tip);
      saveHistory(history);
      return sendJson(res, 200, { ok: true, match: target });
    }

    if (req.method === 'GET' && url.pathname === '/calc/meta') {
      return sendJson(res, 200, getCalcMeta());
    }

    if (req.method === 'GET' && url.pathname === '/calc/user-team') {
      try {
        if (fs.existsSync(USER_TEAM_FILE)) {
          return sendJson(res, 200, JSON.parse(fs.readFileSync(USER_TEAM_FILE, 'utf8')));
        }
      } catch {
        // ignore
      }
      return sendJson(res, 200, { paste: '', sets: [] });
    }

    if (req.method === 'POST' && url.pathname === '/calc/user-team') {
      const body = await readJsonBody(req);
      const paste = String(body.paste || '').trim();
      const sets = parsePaste(paste);
      const saved = { paste, sets, updatedAt: new Date().toISOString() };
      fs.writeFileSync(USER_TEAM_FILE, JSON.stringify(saved, null, 2) + '\n');
      return sendJson(res, 200, { ok: true, ...saved });
    }

    if (req.method === 'GET' && url.pathname === '/calc/live') {
      const room = daemon.getTargetRoom(url.searchParams.get('room') || '');
      if (!room) {
        return sendJson(res, 200, { active: false, battle: null });
      }
      const s = room.toSummary();
      const fieldEffects = Object.keys(s.field.effects || {});
      const terrain =
        fieldEffects.find((e) => /terrain/i.test(e)) || 'none';
      const ourSide = s.oppSide; // user's (hopintherobot's) side!
      const foeSide = s.ourSide; // SimonCingus's side!
      const myConds = s.field.oppSideConditions || {};
      const foeConds = s.field.ourSideConditions || {};

      return sendJson(res, 200, {
        active: !s.ended,
        roomId: s.roomId,
        format: toID(s.format || 'gen9championsnationaldex') || 'gen9championsnationaldex',
        formatName: s.format,
        turn: s.turn,
        ended: s.ended,
        winner: s.winner,
        field: {
          weather: s.field.weather?.name || 'none',
          terrain,
          ourSR: Boolean(myConds['Stealth Rock']),
          ourSpikes: Number(myConds['Spikes']) || 0,
          ourReflect: Boolean(myConds['Reflect']),
          ourLightScreen: Boolean(myConds['Light Screen']),
          ourTailwind: Boolean(myConds['Tailwind']),
          oppSR: Boolean(foeConds['Stealth Rock']),
          oppSpikes: Number(foeConds['Spikes']) || 0,
          oppReflect: Boolean(foeConds['Reflect']),
          oppLightScreen: Boolean(foeConds['Light Screen']),
          oppTailwind: Boolean(foeConds['Tailwind']),
        },
        myActive: s.active.opponent, // hopintherobot's active
        foeActive: s.active.ours, // SimonCingus's active
        myRevealed: s.oppRevealed,
        myPreview: s.preview.opponent,
        foePreview: s.preview.ours,
        foeTeamId: daemon.lastAcceptedTeam?.id || null,
        foeTeamName: daemon.lastAcceptedTeam?.name || null,
        sides: { mySide: ourSide, foeSide },
      });
    }

    if (req.method === 'POST' && url.pathname === '/calc') {
      const body = await readJsonBody(req);
      const result = calcMatchup(body);
      return sendJson(res, 200, result);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('[HTTP ERROR]', err);
    return sendJson(res, 500, { error: err?.message || String(err) });
  }
});

server.listen(CONFIG.controlPort, CONFIG.controlHost, () => {
  console.log(`[CONTROL] Showdown Engine API listening on http://${CONFIG.controlHost}:${CONFIG.controlPort}`);
});
