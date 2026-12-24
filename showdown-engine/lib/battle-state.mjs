import { toID } from './teams.mjs';

function parseCondition(condStr) {
  const raw = String(condStr || '').trim();
  if (!raw || raw === '0 fnt' || raw.endsWith(' fnt')) {
    return { raw: '0 fnt', hp: 0, maxHp: 100, hpPct: 0, status: 'fnt', fainted: true };
  }
  const [hpPart, statusPart] = raw.split(/\s+/);
  let hp = 100;
  let maxHp = 100;
  if (hpPart && hpPart.includes('/')) {
    const [n, d] = hpPart.split('/');
    hp = parseFloat(n) || 0;
    maxHp = parseFloat(d) || 100;
  }
  const hpPct = maxHp > 0 ? Math.round((hp / maxHp) * 1000) / 10 : 0;
  return {
    raw,
    hp,
    maxHp,
    hpPct,
    status: statusPart || '',
    fainted: hp <= 0,
  };
}

function emptyBoosts() {
  return { atk: 0, def: 0, spa: 0, spd: 0, spe: 0, accuracy: 0, evasion: 0 };
}

function parseIdent(identStr) {
  // e.g. "p2a: Alomomola" or "p1: Terapagos"
  const m = /^([p][12])[a-c]?:\s*(.+)$/.exec(String(identStr || '').trim());
  if (!m) return { side: '', nickname: String(identStr || '').trim() };
  return { side: m[1], nickname: m[2].trim() };
}

function parseSpeciesDetails(detailsStr) {
  const parts = String(detailsStr || '').split(',').map((s) => s.trim());
  const species = parts[0] || 'Unknown';
  let level = 100;
  let gender = '';
  for (const p of parts.slice(1)) {
    if (p === 'M' || p === 'F') gender = p;
    else if (p.startsWith('L')) level = parseInt(p.slice(1), 10) || 100;
  }
  return { species, level, gender, raw: String(detailsStr || '') };
}

export class BattleRoomState {
  constructor(roomId, ourUserid = 'simoncingus') {
    this.roomId = roomId;
    this.ourUserid = toID(ourUserid);
    this.title = '';
    this.format = '';
    this.gen = 9;
    this.gametype = 'singles';
    this.players = { p1: '', p2: '' };
    this.ourSide = '';
    this.oppSide = '';
    this.preview = { p1: [], p2: [] };
    this.turn = 0;
    this.ended = false;
    this.winner = null;
    this.tie = false;

    this.weather = { name: 'none', sinceTurn: 0 };
    this.fieldEffects = {}; // e.g. { 'Psychic Terrain': { sinceTurn: 1 } }
    this.sideConditions = { p1: {}, p2: {} }; // e.g. { 'Stealth Rock': 1, 'Spikes': 2 }

    this.active = {
      p1: null,
      p2: null,
    };

    // Tracked roster info for both sides from public stream
    this.revealed = {
      p1: {},
      p2: {},
    };

    this.lastRequest = null;
    this.choiceSentForRqid = null;
    this.lastChoice = null;
    this.lastError = null;

    this.turnLogs = { 0: [] };
    this.lastMoveContext = null;
    this.updatedAt = Date.now();
  }

  logEvent(text) {
    if (!this.turnLogs[this.turn]) this.turnLogs[this.turn] = [];
    this.turnLogs[this.turn].push(text);
  }

  getOrCreateRevealed(side, nickname, speciesHint = '') {
    if (!side || !this.revealed[side]) return null;
    // Key by nickname first; if species changes forme (e.g. Greninja -> Greninja-Mega), nickname stays consistent!
    const key = nickname || speciesHint;
    if (!key) return null;
    if (!this.revealed[side][key]) {
      this.revealed[side][key] = {
        nickname,
        species: speciesHint || nickname,
        condition: '100/100',
        hpPct: 100,
        status: '',
        fainted: false,
        item: '',
        lostItem: '',
        ability: '',
        moves: [],
        teraType: '',
      };
    } else if (speciesHint) {
      this.revealed[side][key].species = speciesHint;
    }
    return this.revealed[side][key];
  }

  handleLine(rawLine) {
    if (!rawLine || !rawLine.startsWith('|')) return null;
    this.updatedAt = Date.now();
    const parts = rawLine.split('|');
    const cmd = parts[1];

    switch (cmd) {
      case 'title': {
        this.title = parts[2] || '';
        break;
      }
      case 'gametype': {
        this.gametype = parts[2] || 'singles';
        break;
      }
      case 'gen': {
        this.gen = parseInt(parts[2], 10) || 9;
        break;
      }
      case 'tier': {
        this.format = parts[2] || '';
        break;
      }
      case 'player': {
        const side = parts[2];
        const name = parts[3] || '';
        if ((side === 'p1' || side === 'p2') && name) {
          this.players[side] = name;
          if (toID(name) === this.ourUserid) {
            this.ourSide = side;
            this.oppSide = side === 'p1' ? 'p2' : 'p1';
          } else if (!this.ourSide) {
            // Leave unset until our player line arrives
          }
        }
        break;
      }
      case 'poke': {
        const side = parts[2];
        const details = parseSpeciesDetails(parts[3]);
        if (side === 'p1' || side === 'p2') {
          this.preview[side].push(details.species);
        }
        break;
      }
      case 'teampreview': {
        this.logEvent('Team Preview started');
        break;
      }
      case 'turn': {
        this.turn = parseInt(parts[2], 10) || this.turn + 1;
        if (!this.turnLogs[this.turn]) this.turnLogs[this.turn] = [];
        return { type: 'turn', turn: this.turn };
      }
      case 'request': {
        const jsonStr = parts.slice(2).join('|').trim();
        if (!jsonStr) break;
        try {
          const req = JSON.parse(jsonStr);
          this.lastRequest = req;
          this.choiceSentForRqid = null;
          this.lastError = null;
          return { type: 'request', req };
        } catch {
          // ignore malformed request
        }
        break;
      }
      case 'error': {
        const msg = parts.slice(2).join('|').trim();
        this.lastError = msg;
        this.logEvent(`ERROR: ${msg}`);
        if (msg.includes('[Invalid choice]') || msg.includes('[Unavailable choice]')) {
          this.choiceSentForRqid = null;
          return { type: 'choice_error', error: msg };
        }
        break;
      }
      case 'switch':
      case 'drag':
      case 'replace': {
        const { side, nickname } = parseIdent(parts[2]);
        const details = parseSpeciesDetails(parts[3]);
        const cond = parseCondition(parts[4]);
        if (side === 'p1' || side === 'p2') {
          const mon = this.getOrCreateRevealed(side, nickname, details.species);
          if (mon) {
            mon.condition = cond.raw;
            mon.hpPct = cond.hpPct;
            mon.status = cond.status;
            mon.fainted = cond.fainted;
          }
          this.active[side] = {
            nickname,
            species: details.species,
            condition: cond.raw,
            hpPct: cond.hpPct,
            status: cond.status,
            boosts: emptyBoosts(),
            volatiles: [],
          };
          const verb = cmd === 'drag' ? 'dragged out' : 'switched in';
          this.logEvent(`${side} ${details.species} ${verb} (${cond.hpPct}%${cond.status ? ' ' + cond.status : ''})`);
        }
        break;
      }
      case 'detailschange':
      case '-formechange': {
        const { side, nickname } = parseIdent(parts[2]);
        const details = parseSpeciesDetails(parts[3]);
        if (side && this.active[side]) {
          this.active[side].species = details.species;
          this.getOrCreateRevealed(side, nickname, details.species);
          this.logEvent(`${side} ${nickname} transformed into ${details.species}`);
        }
        break;
      }
      case '-mega': {
        const { side, nickname } = parseIdent(parts[2]);
        const megaStone = parts[4] || '';
        const mon = this.getOrCreateRevealed(side, nickname);
        if (mon && megaStone) mon.item = megaStone;
        this.logEvent(`${side} ${nickname} Mega Evolved (${megaStone})`);
        break;
      }
      case '-terastallize': {
        const { side, nickname } = parseIdent(parts[2]);
        const tera = parts[3] || '';
        const mon = this.getOrCreateRevealed(side, nickname);
        if (mon) mon.teraType = tera;
        if (this.active[side]) this.active[side].teraType = tera;
        this.logEvent(`${side} ${nickname} Terastallized into ${tera}`);
        break;
      }
      case 'move': {
        const { side, nickname } = parseIdent(parts[2]);
        const moveName = parts[3] || '';
        const mon = this.getOrCreateRevealed(side, nickname);
        if (mon && moveName && !mon.moves.includes(moveName)) {
          mon.moves.push(moveName);
        }
        this.lastMoveContext = { side, nickname, moveName };
        this.logEvent(`${side} ${this.active[side]?.species || nickname} used ${moveName}`);
        break;
      }
      case 'cant': {
        const { side, nickname } = parseIdent(parts[2]);
        const reason = parts[3] || '';
        const move = parts[4] ? ` (${parts[4]})` : '';
        this.logEvent(`${side} ${this.active[side]?.species || nickname} couldn't move: ${reason}${move}`);
        break;
      }
      case '-damage':
      case '-heal':
      case '-sethp': {
        const { side, nickname } = parseIdent(parts[2]);
        const cond = parseCondition(parts[3]);
        const from = parts.slice(4).join(' ').trim();
        const mon = this.getOrCreateRevealed(side, nickname);
        const prevPct = mon ? mon.hpPct : null;
        if (mon) {
          mon.condition = cond.raw;
          mon.hpPct = cond.hpPct;
          mon.status = cond.status;
          mon.fainted = cond.fainted;
          if (from.includes('[from] item: ')) {
            const m = /\[from\] item: ([^|\]]+)/.exec(from);
            if (m && !mon.lostItem) mon.item = m[1].trim();
          }
        }
        if (this.active[side] && this.active[side].nickname === nickname) {
          this.active[side].condition = cond.raw;
          this.active[side].hpPct = cond.hpPct;
          this.active[side].status = cond.status;
        }
        const deltaStr =
          prevPct !== null ? ` (${prevPct}% -> ${cond.hpPct}%)` : ` (${cond.hpPct}%)`;
        const tag = cmd === '-heal' ? 'healed' : 'HP';
        this.logEvent(
          `  ${side} ${this.active[side]?.species || nickname} ${tag}${deltaStr}${from ? ' ' + from : ''}`
        );
        break;
      }
      case 'faint': {
        const { side, nickname } = parseIdent(parts[2]);
        const mon = this.getOrCreateRevealed(side, nickname);
        if (mon) {
          mon.condition = '0 fnt';
          mon.hpPct = 0;
          mon.status = 'fnt';
          mon.fainted = true;
        }
        if (this.active[side] && this.active[side].nickname === nickname) {
          this.active[side].condition = '0 fnt';
          this.active[side].hpPct = 0;
          this.active[side].status = 'fnt';
        }
        this.logEvent(`  ${side} ${this.active[side]?.species || nickname} fainted!`);
        break;
      }
      case '-status': {
        const { side, nickname } = parseIdent(parts[2]);
        const status = parts[3] || '';
        const mon = this.getOrCreateRevealed(side, nickname);
        if (mon) mon.status = status;
        if (this.active[side] && this.active[side].nickname === nickname) {
          this.active[side].status = status;
        }
        this.logEvent(`  ${side} ${this.active[side]?.species || nickname} inflicted with ${status}`);
        break;
      }
      case '-curestatus': {
        const { side, nickname } = parseIdent(parts[2]);
        const mon = this.getOrCreateRevealed(side, nickname);
        if (mon) mon.status = '';
        if (this.active[side] && this.active[side].nickname === nickname) {
          this.active[side].status = '';
        }
        this.logEvent(`  ${side} ${nickname} cured status`);
        break;
      }
      case '-boost':
      case '-unboost': {
        const { side, nickname } = parseIdent(parts[2]);
        const stat = parts[3];
        const amt = (parseInt(parts[4], 10) || 0) * (cmd === '-unboost' ? -1 : 1);
        if (this.active[side] && stat in this.active[side].boosts) {
          this.active[side].boosts[stat] = Math.max(
            -6,
            Math.min(6, this.active[side].boosts[stat] + amt)
          );
        }
        this.logEvent(
          `  ${side} ${this.active[side]?.species || nickname} ${amt >= 0 ? '+' : ''}${amt} ${stat}`
        );
        break;
      }
      case '-setboost': {
        const { side } = parseIdent(parts[2]);
        const stat = parts[3];
        const amt = parseInt(parts[4], 10) || 0;
        if (this.active[side] && stat in this.active[side].boosts) {
          this.active[side].boosts[stat] = amt;
        }
        break;
      }
      case '-clearboost': {
        const { side } = parseIdent(parts[2]);
        if (this.active[side]) this.active[side].boosts = emptyBoosts();
        this.logEvent(`  ${side} boosts cleared`);
        break;
      }
      case '-clearallboost': {
        if (this.active.p1) this.active.p1.boosts = emptyBoosts();
        if (this.active.p2) this.active.p2.boosts = emptyBoosts();
        this.logEvent('  All stat boosts cleared');
        break;
      }
      case '-crit': {
        this.logEvent('  Critical hit!');
        break;
      }
      case '-supereffective': {
        this.logEvent('  Super effective!');
        break;
      }
      case '-resisted': {
        this.logEvent('  Resisted');
        break;
      }
      case '-immune': {
        const { side, nickname } = parseIdent(parts[2]);
        this.logEvent(`  ${side} ${this.active[side]?.species || nickname} is immune!`);
        break;
      }
      case '-miss': {
        this.logEvent('  Attack missed!');
        break;
      }
      case '-item': {
        const { side, nickname } = parseIdent(parts[2]);
        const item = parts[3] || '';
        const mon = this.getOrCreateRevealed(side, nickname);
        if (mon) {
          mon.item = item;
          mon.lostItem = '';
        }
        this.logEvent(`  ${side} ${nickname} item: ${item}`);
        break;
      }
      case '-enditem': {
        const { side, nickname } = parseIdent(parts[2]);
        const item = parts[3] || '';
        const extra = parts.slice(4).join(' ');
        const mon = this.getOrCreateRevealed(side, nickname);
        if (mon) {
          mon.item = '';
          mon.lostItem = item;
        }
        this.logEvent(`  ${side} ${nickname} lost item ${item} ${extra}`.trim());
        break;
      }
      case '-ability': {
        const { side, nickname } = parseIdent(parts[2]);
        const ability = parts[3] || '';
        const mon = this.getOrCreateRevealed(side, nickname);
        if (mon && ability) mon.ability = ability;
        this.logEvent(`  ${side} ${nickname} ability: ${ability}`);
        break;
      }
      case '-weather': {
        const w = parts[2] || 'none';
        const isUpkeep = (parts[3] || '').includes('[upkeep]');
        if (w === 'none') {
          this.weather = { name: 'none', sinceTurn: this.turn };
          this.logEvent('  Weather ended');
        } else {
          if (!isUpkeep || this.weather.name !== w) {
            this.weather = { name: w, sinceTurn: this.turn };
            this.logEvent(`  Weather started: ${w}`);
          }
        }
        break;
      }
      case '-fieldstart': {
        const eff = (parts[2] || '').replace(/^move:\s*/, '').trim();
        if (eff) {
          this.fieldEffects[eff] = { sinceTurn: this.turn };
          this.logEvent(`  Field started: ${eff}`);
        }
        break;
      }
      case '-fieldend': {
        const eff = (parts[2] || '').replace(/^move:\s*/, '').trim();
        if (eff) {
          delete this.fieldEffects[eff];
          this.logEvent(`  Field ended: ${eff}`);
        }
        break;
      }
      case '-sidestart': {
        const side = (parts[2] || '').slice(0, 2);
        const cond = (parts[3] || '').replace(/^move:\s*/, '').trim();
        if ((side === 'p1' || side === 'p2') && cond) {
          this.sideConditions[side][cond] = (this.sideConditions[side][cond] || 0) + 1;
          this.logEvent(`  ${side} side condition: ${cond} (x${this.sideConditions[side][cond]})`);
        }
        break;
      }
      case '-sideend': {
        const side = (parts[2] || '').slice(0, 2);
        const cond = (parts[3] || '').replace(/^move:\s*/, '').trim();
        if ((side === 'p1' || side === 'p2') && cond) {
          delete this.sideConditions[side][cond];
          this.logEvent(`  ${side} cleared: ${cond}`);
        }
        break;
      }
      case '-start': {
        const { side } = parseIdent(parts[2]);
        const vol = (parts[3] || '').replace(/^move:\s*/, '').trim();
        if (side && this.active[side] && vol && !this.active[side].volatiles.includes(vol)) {
          this.active[side].volatiles.push(vol);
        }
        break;
      }
      case '-end': {
        const { side } = parseIdent(parts[2]);
        const vol = (parts[3] || '').replace(/^move:\s*/, '').trim();
        if (side && this.active[side] && vol) {
          this.active[side].volatiles = this.active[side].volatiles.filter((v) => v !== vol);
        }
        break;
      }
      case 'win': {
        this.ended = true;
        this.winner = parts[2] || '';
        this.logEvent(`WINNER: ${this.winner}`);
        return { type: 'end', winner: this.winner };
      }
      case 'tie': {
        this.ended = true;
        this.tie = true;
        this.logEvent('Battle ended in a tie');
        return { type: 'end', winner: null, tie: true };
      }
    }
    return null;
  }

  getPhase() {
    if (this.ended) return 'ended';
    const req = this.lastRequest;
    if (!req || req.wait) return 'waiting';
    if (this.choiceSentForRqid !== null && this.choiceSentForRqid === req.rqid) {
      return 'waiting';
    }
    if (req.teamPreview) return 'teampreview';
    if (Array.isArray(req.forceSwitch) && req.forceSwitch.some(Boolean)) return 'forceswitch';
    if (Array.isArray(req.active)) return 'move';
    return 'waiting';
  }

  needsAction() {
    const phase = this.getPhase();
    return phase === 'teampreview' || phase === 'forceswitch' || phase === 'move';
  }

  markChoiceSent(choice) {
    this.lastChoice = choice;
    if (this.lastRequest && this.lastRequest.rqid !== undefined) {
      this.choiceSentForRqid = this.lastRequest.rqid;
    }
  }

  toSummary() {
    const phase = this.getPhase();
    const ourSide = this.ourSide || 'p1';
    const oppSide = this.oppSide || (ourSide === 'p1' ? 'p2' : 'p1');
    const req = this.lastRequest;

    const ourTeam = (req?.side?.pokemon || []).map((p, idx) => ({
      slot: idx + 1,
      ident: p.ident,
      details: p.details,
      condition: p.condition,
      active: Boolean(p.active),
      stats: p.stats,
      moves: p.moves,
      ability: p.ability || p.baseAbility,
      item: p.item,
    }));

    const activeReq = req?.active?.[0] || null;
    const availableMoves = (activeReq?.moves || []).map((m, idx) => ({
      slot: idx + 1,
      move: m.move,
      id: m.id,
      pp: m.pp,
      maxpp: m.maxpp,
      target: m.target,
      disabled: Boolean(m.disabled),
    }));

    const recentTurns = Object.keys(this.turnLogs)
      .map(Number)
      .sort((a, b) => a - b)
      .slice(-3)
      .map((t) => ({ turn: t, events: this.turnLogs[t] }));

    return {
      roomId: this.roomId,
      format: this.format,
      turn: this.turn,
      phase,
      needsAction: this.needsAction(),
      ended: this.ended,
      winner: this.winner,
      rqid: req?.rqid ?? null,
      lastError: this.lastError,
      ourSide,
      oppSide,
      players: this.players,
      preview: {
        ours: this.preview[ourSide] || [],
        opponent: this.preview[oppSide] || [],
      },
      field: {
        weather: this.weather,
        effects: this.fieldEffects,
        ourSideConditions: this.sideConditions[ourSide] || {},
        oppSideConditions: this.sideConditions[oppSide] || {},
      },
      active: {
        ours: this.active[ourSide],
        opponent: this.active[oppSide],
      },
      actionOptions: {
        canMegaEvo: Boolean(activeReq?.canMegaEvo),
        trapped: Boolean(activeReq?.trapped),
        maybeTrapped: Boolean(activeReq?.maybeTrapped),
        forceSwitch: Boolean(req?.forceSwitch?.some(Boolean)),
        teamPreview: Boolean(req?.teamPreview),
        moves: availableMoves,
      },
      ourTeam,
      oppRevealed: Object.values(this.revealed[oppSide] || {}),
      recentTurns,
    };
  }
}
