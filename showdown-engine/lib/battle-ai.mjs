import { Generations, toID } from '@smogon/calc';
import { calcMatchup, resolveSpeciesName } from './calcdex.mjs';

const gen = Generations.get(9);

const PRIORITY_MOVES = new Set([
  'extremespeed', 'firstimpression', 'fakeout',
  'aquajet', 'bulletpunch', 'iceshard', 'machpunch', 'quickattack',
  'shadowsneak', 'suckerpunch', 'vacuumwave', 'accelerock',
  'jetpunch', 'waterShuriken', 'watershuriken', 'grassyglide', 'thunderclap',
]);

const RECOVERY_MOVES = new Set([
  'recover', 'roost', 'softboiled', 'slackoff', 'morningsun', 'synthesis',
  'moonlight', 'shoreup', 'milkdrink', 'healorder', 'strengthsap', 'wish', 'rest',
]);

const SETUP_MOVES = new Set([
  'dragondance', 'swordsdance', 'calmmind', 'nastyplot', 'quiverdance',
  'bulkup', 'irondefense', 'agility', 'shellsmash', 'victorydance',
  'shiftgear', 'tailglow', 'coil', 'tidyup', 'curse',
]);

const PIVOT_MOVES = new Set([
  'uturn', 'voltswitch', 'flipturn', 'partingshot', 'teleport', 'chillyreception', 'shedtail',
]);

const PHAZE_MOVES = new Set(['whirlwind', 'roar', 'circlethrow', 'dragontail']);

const DRAIN_MOVES = new Set(['drainpunch', 'leechlife', 'gigadrain', 'bitterblade', 'hornleech', 'drainingkiss', 'paraboliccharge']);

const FALLBACK_STAB_BY_TYPE = {
  Normal: 'Body Slam',
  Fire: 'Flamethrower',
  Water: 'Surf',
  Electric: 'Thunderbolt',
  Grass: 'Energy Ball',
  Ice: 'Ice Beam',
  Fighting: 'Close Combat',
  Poison: 'Sludge Bomb',
  Ground: 'Earthquake',
  Flying: 'Hurricane',
  Psychic: 'Psychic',
  Bug: 'U-turn',
  Rock: 'Stone Edge',
  Ghost: 'Shadow Ball',
  Dragon: 'Draco Meteor',
  Dark: 'Knock Off',
  Steel: 'Flash Cannon',
  Fairy: 'Moonblast',
};

function parseHpPct(condition) {
  const s = String(condition || '');
  if (!s || s.endsWith('fnt') || s === '0 fnt') return 0;
  const part = s.split(' ')[0];
  if (part.includes('/')) {
    const [cur, max] = part.split('/').map(Number);
    if (!max) return 0;
    return Math.round((cur / max) * 1000) / 10;
  }
  const n = Number(part);
  return Number.isFinite(n) ? n : 100;
}

function parseStatus(condition) {
  const parts = String(condition || '').trim().split(/\s+/);
  return parts[1] && parts[1] !== 'fnt' ? parts[1] : '';
}

function extractSpeciesFromDetails(details) {
  return String(details || '').split(',')[0].trim();
}

function getFieldObject(summary) {
  const effects = Object.keys(summary.field?.effects || {});
  const terrain = effects.find((e) => /terrain/i.test(e)) || 'none';
  const ourC = summary.field?.ourSideConditions || {};
  const oppC = summary.field?.oppSideConditions || {};
  return {
    weather: summary.field?.weather?.name || 'none',
    terrain,
    trickRoom: Boolean(summary.field?.effects?.['Trick Room']),
    ourSR: Boolean(ourC['Stealth Rock']),
    ourSpikes: Number(ourC['Spikes']) || 0,
    ourTSpikes: Number(ourC['Toxic Spikes']) || 0,
    ourWeb: Boolean(ourC['Sticky Web']),
    ourReflect: Boolean(ourC['Reflect']) || Boolean(ourC['Aurora Veil']),
    ourLightScreen: Boolean(ourC['Light Screen']) || Boolean(ourC['Aurora Veil']),
    ourAuroraVeil: Boolean(ourC['Aurora Veil']),
    ourTailwind: Boolean(ourC['Tailwind']),
    oppSR: Boolean(oppC['Stealth Rock']),
    oppSpikes: Number(oppC['Spikes']) || 0,
    oppTSpikes: Number(oppC['Toxic Spikes']) || 0,
    oppWeb: Boolean(oppC['Sticky Web']),
    oppReflect: Boolean(oppC['Reflect']) || Boolean(oppC['Aurora Veil']),
    oppLightScreen: Boolean(oppC['Light Screen']) || Boolean(oppC['Aurora Veil']),
    oppTailwind: Boolean(oppC['Tailwind']),
  };
}

function estimateHazardDamagePct(speciesName, itemId, fieldObj, isOurSide = true) {
  if (toID(itemId) === 'heavydutyboots') return 0;
  const sp = gen.species.get(toID(resolveSpeciesName(speciesName, itemId)));
  const types = sp?.types || ['Normal'];
  let dmg = 0;

  const hasSR = isOurSide ? fieldObj.ourSR : fieldObj.oppSR;
  const spikes = isOurSide ? fieldObj.ourSpikes : fieldObj.oppSpikes;

  if (hasSR) {
    let mult = 1;
    for (const t of types) {
      if (t === 'Fire' || t === 'Ice' || t === 'Flying' || t === 'Bug') mult *= 2;
      if (t === 'Fighting' || t === 'Ground' || t === 'Steel') mult *= 0.5;
    }
    dmg += 12.5 * mult;
  }

  const grounded = !types.includes('Flying');
  if (grounded && spikes > 0) {
    dmg += spikes === 1 ? 12.5 : spikes === 2 ? 16.7 : 25;
  }
  return dmg;
}

function buildOurCalcSpec(teamMon, activeState, teamSets = [], forceMega = false) {
  const speciesRaw = activeState?.species || extractSpeciesFromDetails(teamMon.details);
  const setMatch = teamSets.find((s) => toID(s.species) === toID(speciesRaw) || toID(s.species) === toID(speciesRaw.split('-')[0]));
  let species = resolveSpeciesName(speciesRaw, teamMon.item);

  // If evaluating Mega Evolution, try finding Mega species
  if (forceMega && !species.includes('-Mega')) {
    const base = species.split('-')[0];
    const megaZ = gen.species.get(toID(`${base}-Mega-Z`));
    const megaY = gen.species.get(toID(`${base}-Mega-Y`));
    const megaX = gen.species.get(toID(`${base}-Mega-X`));
    const mega = gen.species.get(toID(`${base}-Mega`));
    const itemId = toID(teamMon.item || '');
    if (itemId.endsWith('z') && megaZ) species = megaZ.name;
    else if (itemId.endsWith('y') && megaY) species = megaY.name;
    else if (itemId.endsWith('x') && megaX) species = megaX.name;
    else if (mega) species = mega.name;
  }

  return {
    species,
    level: 100,
    nature: setMatch?.nature || 'Serious',
    evs: setMatch?.evs || { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 },
    item: teamMon.item || '',
    ability: teamMon.ability || setMatch?.ability || '',
    status: activeState?.status || parseStatus(teamMon.condition),
    hpPct: activeState ? activeState.hpPct : parseHpPct(teamMon.condition),
    boosts: activeState?.boosts || {},
    moves: (teamMon.moves || []).map((m) => {
      const md = gen.moves.get(toID(m));
      return md ? md.name : m;
    }),
  };
}

function buildOppCalcSpec(oppActive, oppRevealedList = []) {
  const species = resolveSpeciesName(oppActive?.species || 'Pikachu', '');
  const rev = oppRevealedList.find(
    (p) => toID(p.species) === toID(oppActive?.species) || toID(p.nickname) === toID(oppActive?.nickname)
  );
  const spData = gen.species.get(toID(species));
  const types = spData?.types || ['Normal'];

  // Assume competitive offensive/bulky spread based on base stats
  const bs = spData?.baseStats || { hp: 80, atk: 80, def: 80, spa: 80, spd: 80, spe: 80 };
  const isSpecial = bs.spa > bs.atk;
  const isFast = bs.spe >= 85;
  const evs = isFast
    ? { hp: 0, atk: isSpecial ? 0 : 252, def: 0, spa: isSpecial ? 252 : 0, spd: 4, spe: 252 }
    : { hp: 252, atk: isSpecial ? 0 : 252, def: 4, spa: isSpecial ? 252 : 0, spd: 0, spe: 0 };
  const nature = isFast ? (isSpecial ? 'Timid' : 'Jolly') : (isSpecial ? 'Modest' : 'Adamant');

  const moves = [...(rev?.moves || [])];
  // Pad unrevealed moves with STAB fallbacks so AI respects opponent's threat
  if (moves.length < 2) {
    for (const t of types) {
      const fb = FALLBACK_STAB_BY_TYPE[t];
      if (fb && !moves.some((m) => toID(m) === toID(fb))) {
        moves.push(fb);
      }
    }
  }

  return {
    species,
    level: 100,
    nature,
    evs,
    item: rev?.item || '',
    ability: rev?.ability || (spData?.abilities ? spData.abilities[0] : ''),
    status: oppActive?.status || '',
    hpPct: oppActive?.hpPct ?? 100,
    boosts: oppActive?.boosts || {},
    moves: moves.slice(0, 4),
  };
}

function getEffectiveSpeedOrder(ourSpe, oppSpe, trickRoom) {
  if (trickRoom) return ourSpe < oppSpe ? 'faster' : ourSpe > oppSpe ? 'slower' : 'tie';
  return ourSpe > oppSpe ? 'faster' : ourSpe < oppSpe ? 'slower' : 'tie';
}

function chooseTeamPreviewLead(summary, teamSets = []) {
  const team = summary.ourTeam || [];
  if (!team.length) return { choice: 'team 123456', reason: 'default lead' };

  let bestSlot = 1;
  let bestScore = -1e9;

  for (const mon of team) {
    const moves = new Set((mon.moves || []).map(toID));
    const ab = toID(mon.ability || '');
    let score = 0;

    if (moves.has('auroraveil') && (ab === 'snowwarning' || toID(mon.item) === 'froslassite')) score += 45;
    if (moves.has('stealthrock')) score += 28;
    if (moves.has('ceaselessedge')) score += 26;
    if (moves.has('spikes') || moves.has('stickyweb')) score += 20;
    if (ab === 'drought' || ab === 'sandstream' || ab === 'drizzle' || ab === 'snowwarning' || ab === 'electricsurge') score += 22;
    if (moves.has('uturn') || moves.has('voltswitch') || moves.has('flipturn') || moves.has('partingshot')) score += 16;
    if (moves.has('taunt')) score += 10;
    // Slight preference against leading our dedicated late-game sweeper
    if (moves.has('dragondance') || moves.has('calmmind') || moves.has('swordsdance')) score -= 12;

    if (score > bestScore) {
      bestScore = score;
      bestSlot = mon.slot;
    }
  }

  const order = [bestSlot];
  for (let s = 1; s <= team.length; s++) {
    if (s !== bestSlot) order.push(s);
  }
  const leadName = extractSpeciesFromDetails(team[bestSlot - 1]?.details || '');
  return {
    choice: `team ${order.join('')}`,
    reason: `Lead ${leadName} (slot ${bestSlot}, score ${bestScore})`,
  };
}

function scoreSwitchCandidate(mon, oppSpec, fieldObj, format, teamSets) {
  const hpPct = parseHpPct(mon.condition);
  if (hpPct <= 0 || mon.active) return -1e9;

  const species = extractSpeciesFromDetails(mon.details);
  const hazardDmg = estimateHazardDamagePct(species, mon.item, fieldObj, true);
  if (hazardDmg >= hpPct) return -500; // dies on entry!

  const effectiveHp = Math.max(1, hpPct - hazardDmg);
  const ourSpec = buildOurCalcSpec(mon, null, teamSets, false);
  ourSpec.hpPct = effectiveHp;

  let res;
  try {
    res = calcMatchup({ attacker: ourSpec, defender: oppSpec, field: fieldObj, format });
  } catch {
    return -100;
  }

  const bestOut = res.outgoing.reduce((mx, m) => Math.max(mx, m.maxPct || 0), 0);
  const bestOutMin = res.outgoing.reduce((mx, m) => Math.max(mx, m.minPct || 0), 0);
  const worstIn = res.incoming.reduce((mx, m) => Math.max(mx, m.maxPct || 0), 0);
  const speedOrder = getEffectiveSpeedOrder(
    res.attacker.effectiveSpeed,
    res.defender.effectiveSpeed,
    fieldObj.trickRoom
  );

  let score = 0;
  // Reward taking low damage on switch-in
  score += Math.max(-120, 60 - worstIn * 1.15);
  // Reward threatening the opponent back
  score += Math.min(90, bestOut * 0.85);
  // Big bonus if we threaten an immediate KO and survive the switch-in
  if (worstIn < effectiveHp * 0.85 && bestOutMin >= (oppSpec.hpPct || 100)) {
    score += speedOrder === 'faster' ? 55 : 30;
  }
  // Penalty if we get OHKO'd on switch-in
  if (worstIn >= effectiveHp) {
    score -= 90;
  }
  // Hazard tax
  score -= hazardDmg * 0.9;
  // Bonus for healthy mons
  score += effectiveHp * 0.15;
  // Weather counter bonus
  const ab = toID(mon.ability || '');
  if (ab === 'snowwarning' && fieldObj.weather === 'RainDance') score += 25;
  if (ab === 'intimidate') score += 15;
  if (ab === 'dauntlessshield') score += 12;

  return score;
}

export function chooseBestAction(summary, { teamSets = [], lastSwitchTurn = -99 } = {}) {
  try {
    if (!summary || summary.ended) return null;
    const phase = summary.phase;

    if (phase === 'teampreview') {
      return chooseTeamPreviewLead(summary, teamSets);
    }

    const format = toID(summary.format || 'gen9championsnationaldex') || 'gen9championsnationaldex';
    const fieldObj = getFieldObject(summary);
    const oppSpec = buildOppCalcSpec(summary.active?.opponent, summary.oppRevealed || []);

    // Force switch
    if (phase === 'forceswitch') {
      let bestSlot = null;
      let bestScore = -1e9;
      for (const mon of summary.ourTeam || []) {
        if (mon.active || parseHpPct(mon.condition) <= 0) continue;
        const sc = scoreSwitchCandidate(mon, oppSpec, fieldObj, format, teamSets);
        if (sc > bestScore) {
          bestScore = sc;
          bestSlot = mon.slot;
        }
      }
      if (!bestSlot) {
        const fallback = (summary.ourTeam || []).find((m) => !m.active && parseHpPct(m.condition) > 0);
        bestSlot = fallback ? fallback.slot : 2;
      }
      const targetName = extractSpeciesFromDetails((summary.ourTeam || [])[bestSlot - 1]?.details || '');
      return {
        choice: `switch ${bestSlot}`,
        reason: `Force-switch to ${targetName} (score ${Math.round(bestScore)})`,
      };
    }

    // Normal move phase
    const activeMon = (summary.ourTeam || []).find((m) => m.active) || summary.ourTeam?.[0];
    if (!activeMon) return { choice: 'move 1', reason: 'fallback' };

    const canMega = Boolean(summary.actionOptions?.canMegaEvo);
    const ourSpec = buildOurCalcSpec(activeMon, summary.active?.ours, teamSets, canMega);
    const calc = calcMatchup({ attacker: ourSpec, defender: oppSpec, field: fieldObj, format });

    const speedOrder = getEffectiveSpeedOrder(
      calc.attacker.effectiveSpeed,
      calc.defender.effectiveSpeed,
      fieldObj.trickRoom
    );
    const ourHpPct = summary.active?.ours?.hpPct ?? parseHpPct(activeMon.condition);
    const oppHpPct = summary.active?.opponent?.hpPct ?? 100;
    const oppStatus = summary.active?.opponent?.status || '';
    const oppBoosts = summary.active?.opponent?.boosts || {};
    const ourBoosts = summary.active?.ours?.boosts || {};
    const oppTypes = calc.defender.types || [];
    const oppRev = (summary.oppRevealed || []).find(
      (p) => toID(p.species) === toID(summary.active?.opponent?.species)
    );
    const oppHasItem = !oppRev?.lostItem;

    const worstIn = calc.incoming.reduce((mx, m) => Math.max(mx, m.maxPct || 0), 0);
    const weAreThreatenedOHKO = worstIn >= ourHpPct;
    const oppTotalOffBoost = Math.max(0, (oppBoosts.atk || 0) + (oppBoosts.spa || 0) + (oppBoosts.spe || 0));

    const legalMoves = (summary.actionOptions?.moves || []).filter((m) => !m.disabled);
    let bestMoveChoice = null;
    let bestMoveScore = -1e9;
    let bestMoveDesc = '';

    for (const mOpt of legalMoves) {
      const mId = toID(mOpt.id || mOpt.move);
      const md = gen.moves.get(mId);
      const outCalc = calc.outgoing.find((o) => toID(o.move) === mId);
      const isPriority = PRIORITY_MOVES.has(mId);
      const movesFirst = isPriority || speedOrder === 'faster';
      const acc = md?.accuracy === true || !md?.accuracy ? 100 : md.accuracy;

      let score = 0;

      if (md?.category === 'Status' || (outCalc && outCalc.category === 'Status')) {
        // Status & Utility move scoring
        if (mId === 'auroraveil') {
          const isSnow = fieldObj.weather === 'Snowscape' || fieldObj.weather === 'Hail' || (canMega && toID(activeMon.item) === 'froslassite');
          if (isSnow && !fieldObj.ourAuroraVeil) score = 118;
          else score = -80;
        } else if (mId === 'reflect') {
          score = !fieldObj.ourReflect ? 85 : -80;
        } else if (mId === 'lightscreen') {
          score = !fieldObj.ourLightScreen ? 85 : -80;
        } else if (mId === 'stealthrock') {
          const oppAliveCount = 6 - (summary.oppRevealed || []).filter((p) => p.fainted).length;
          score = !fieldObj.oppSR && oppAliveCount >= 2 ? (summary.turn <= 6 ? 102 : 78) : -80;
        } else if (mId === 'spikes') {
          const oppAliveCount = 6 - (summary.oppRevealed || []).filter((p) => p.fainted).length;
          score = fieldObj.oppSpikes < 3 && oppAliveCount >= 2 ? (86 - fieldObj.oppSpikes * 14) : -80;
        } else if (mId === 'toxicspikes') {
          score = fieldObj.oppTSpikes < 2 ? 72 - fieldObj.oppTSpikes * 18 : -80;
        } else if (mId === 'stickyweb') {
          score = !fieldObj.oppWeb ? 95 : -80;
        } else if (RECOVERY_MOVES.has(mId)) {
          if (ourHpPct < 52 && (!weAreThreatenedOHKO || movesFirst)) {
            score = 105 + (52 - ourHpPct) * 0.8;
          } else if (ourHpPct < 70 && worstIn < 45) {
            score = 62;
          } else {
            score = -40;
          }
        } else if (mId === 'haze' || PHAZE_MOVES.has(mId)) {
          if (oppTotalOffBoost >= 2) score = 128;
          else if (oppTotalOffBoost === 1) score = 68;
          else if (PHAZE_MOVES.has(mId) && (fieldObj.oppSR || fieldObj.oppSpikes > 0)) score = 45;
          else score = -50;
        } else if (mId === 'toxic') {
          const immune = oppStatus || oppTypes.includes('Poison') || oppTypes.includes('Steel');
          score = !immune ? (oppHpPct > 50 ? 86 : 52) : -90;
        } else if (mId === 'willowisp') {
          const immune = oppStatus || oppTypes.includes('Fire');
          const oppPhys = (oppSpec.evs?.atk || 0) >= (oppSpec.evs?.spa || 0);
          score = !immune ? (oppPhys ? 92 : 48) : -90;
        } else if (mId === 'thunderwave' || mId === 'glare') {
          const immune = oppStatus || (mId === 'thunderwave' && (oppTypes.includes('Ground') || oppTypes.includes('Electric')));
          score = !immune ? (speedOrder === 'slower' ? 88 : 58) : -90;
        } else if (mId === 'spore' || mId === 'sleeppowder') {
          const immune = oppStatus || oppTypes.includes('Grass');
          score = !immune ? 108 : -90;
        } else if (SETUP_MOVES.has(mId)) {
          const curBoost = Math.max(ourBoosts.atk || 0, ourBoosts.spa || 0);
          const safeToSetup = (ourHpPct >= 68 && worstIn < ourHpPct * 0.62) || (toID(activeMon.ability) === 'multiscale' && ourHpPct >= 99);
          if (safeToSetup && curBoost < 2) {
            score = 106 - curBoost * 24;
          } else {
            score = -35;
          }
        } else if (mId === 'defog') {
          const ourHaz = (fieldObj.ourSR ? 1 : 0) + fieldObj.ourSpikes + (fieldObj.ourWeb ? 1 : 0);
          const oppHaz = (fieldObj.oppSR ? 1 : 0) + fieldObj.oppSpikes;
          score = ourHaz > oppHaz ? 82 : -60;
        } else if (mId === 'taunt') {
          score = oppHpPct > 40 && worstIn < 45 ? 58 : -30;
        } else if (mId === 'protect') {
          score = (oppStatus === 'tox' || oppStatus === 'brn') && ourHpPct > 35 ? 64 : -25;
        } else if (PIVOT_MOVES.has(mId)) {
          score = 52;
        } else {
          score = 10;
        }
      } else {
        // Damaging move scoring
        const minPct = outCalc?.minPct || 0;
        const maxPct = outCalc?.maxPct || 0;
        const avgPct = (minPct + maxPct) / 2;

        if (maxPct <= 0) {
          score = -120; // immune!
        } else {
          score = avgPct * 1.15;

          // Guaranteed KO!
          if (minPct >= oppHpPct) {
            score += movesFirst ? 155 : 115;
            // Prefer 100% accurate KO over risky move
            score += (acc - 80) * 0.4;
          } else if (maxPct >= oppHpPct) {
            // KO roll
            score += movesFirst ? 105 : 70;
          } else if (minPct * 2 >= oppHpPct) {
            // Clean 2HKO
            score += 32;
          }

          // Accuracy factor (in Snow, Blizzard is 100%; in Rain, Hurricane/Thunder are 100%)
          let effAcc = acc;
          if (mId === 'blizzard' && (fieldObj.weather === 'Snowscape' || fieldObj.weather === 'Hail')) effAcc = 100;
          if ((mId === 'hurricane' || mId === 'thunder') && fieldObj.weather === 'RainDance') effAcc = 100;
          score *= 0.65 + 0.35 * (effAcc / 100);

          // Secondary effect bonuses
          if (mId === 'knockoff' && oppHasItem) score += 22;
          if (mId === 'ceaselessedge' && fieldObj.oppSpikes < 3) score += 26 - fieldObj.oppSpikes * 6;
          if (mId === 'rapidspin' && (fieldObj.ourSR || fieldObj.ourSpikes > 0 || fieldObj.ourWeb)) score += 32;
          if (DRAIN_MOVES.has(mId) && ourHpPct < 75) score += 16;
          if (PIVOT_MOVES.has(mId)) {
            if (toID(activeMon.ability) === 'regenerator' && ourHpPct < 75) score += 28;
            else if (weAreThreatenedOHKO && movesFirst) score += 22;
            else score += 8;
          }
          if (mId === 'scald' && !oppStatus && !oppTypes.includes('Fire')) score += 10;
          if (mId === 'firstimpression') score += 14;
          if (mId === 'explosion' || mId === 'selfdestruct') {
            score += ourHpPct < 30 ? 15 : -80;
          }
        }
      }

      if (score > bestMoveScore) {
        bestMoveScore = score;
        bestMoveChoice = `move ${mOpt.slot}${canMega ? ' mega' : ''}`;
        bestMoveDesc = `${mOpt.move}${canMega ? ' (Mega)' : ''} [score ${Math.round(score)}]`;
      }
    }

    // Evaluate proactive switching (if not trapped and we don't have a clean fast KO)
    const trapped = Boolean(summary.actionOptions?.trapped || summary.actionOptions?.maybeTrapped);
    const hasCleanKO = bestMoveScore >= 175;
    const recentlySwitched = summary.turn - lastSwitchTurn <= 1;

    let bestSwitchChoice = null;
    let bestSwitchScore = -1e9;
    let bestSwitchName = '';

    if (!trapped && !hasCleanKO) {
      for (const mon of summary.ourTeam || []) {
        if (mon.active || parseHpPct(mon.condition) <= 0) continue;
        const sc = scoreSwitchCandidate(mon, oppSpec, fieldObj, format, teamSets);
        if (sc > bestSwitchScore) {
          bestSwitchScore = sc;
          bestSwitchChoice = `switch ${mon.slot}`;
          bestSwitchName = extractSpeciesFromDetails(mon.details);
        }
      }
    }

    // Decide stay vs switch
    const badMatchup =
      (weAreThreatenedOHKO && speedOrder !== 'faster') ||
      (bestMoveScore < 35 && worstIn >= 55) ||
      ((ourBoosts.spa || 0) <= -2 && bestMoveScore < 70) ||
      (toID(activeMon.ability) === 'regenerator' && ourHpPct < 55 && worstIn >= ourHpPct * 0.9);

    const switchThreshold = recentlySwitched ? 95 : badMatchup ? 28 : 115;

    if (bestSwitchChoice && bestSwitchScore > switchThreshold && bestSwitchScore > bestMoveScore + (badMatchup ? -15 : 35)) {
      return {
        choice: bestSwitchChoice,
        isSwitch: true,
        reason: `Switch to ${bestSwitchName} (switch ${Math.round(bestSwitchScore)} vs stay ${Math.round(bestMoveScore)})`,
      };
    }

    if (bestMoveChoice) {
      return {
        choice: bestMoveChoice,
        isSwitch: false,
        reason: bestMoveDesc,
      };
    }

    // Ultimate fallback
    const firstLegal = legalMoves[0];
    if (firstLegal) {
      return { choice: `move ${firstLegal.slot}`, isSwitch: false, reason: 'fallback first legal move' };
    }
    const firstSwitch = (summary.ourTeam || []).find((m) => !m.active && parseHpPct(m.condition) > 0);
    return {
      choice: firstSwitch ? `switch ${firstSwitch.slot}` : 'default',
      isSwitch: Boolean(firstSwitch),
      reason: 'fallback switch/default',
    };
  } catch (err) {
    console.error('[BATTLE-AI] Error deciding move:', err);
    const firstLegal = (summary?.actionOptions?.moves || []).find((m) => !m.disabled);
    if (firstLegal) return { choice: `move ${firstLegal.slot}`, isSwitch: false, reason: 'error fallback move' };
    const firstSwitch = (summary?.ourTeam || []).find((m) => !m.active && parseHpPct(m.condition) > 0);
    return { choice: firstSwitch ? `switch ${firstSwitch.slot}` : 'default', isSwitch: Boolean(firstSwitch), reason: 'error fallback' };
  }
}
