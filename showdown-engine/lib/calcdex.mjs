import { Generations, Pokemon, Move, Field, calculate, toID } from '@smogon/calc';

const gen = Generations.get(9);

let cachedMeta = null;

export function getCalcMeta() {
  if (cachedMeta) return cachedMeta;
  const species = [];
  for (const s of gen.species) {
    if (s && s.name && !s.name.endsWith('-Gmax')) species.push(s.name);
  }
  const moves = [];
  for (const m of gen.moves) {
    if (m && m.name) moves.push(m.name);
  }
  const items = [];
  for (const it of gen.items) {
    if (it && it.name) items.push(it.name);
  }
  const abilities = [];
  for (const ab of gen.abilities) {
    if (ab && ab.name) abilities.push(ab.name);
  }
  const natures = [
    'Adamant', 'Bashful', 'Bold', 'Brave', 'Calm', 'Careful', 'Docile',
    'Gentle', 'Hardy', 'Hasty', 'Impish', 'Jolly', 'Lax', 'Lonely',
    'Mild', 'Modest', 'Naive', 'Naughty', 'Quiet', 'Quirky', 'Rash',
    'Relaxed', 'Sassy', 'Serious', 'Timid',
  ];

  species.sort();
  moves.sort();
  items.sort();
  abilities.sort();

  cachedMeta = { species, moves, items, abilities, natures };
  return cachedMeta;
}

const WEATHER_MAP = {
  none: undefined,
  '': undefined,
  sun: 'Sun',
  sunnyday: 'Sun',
  desolateland: 'Harsh Sunshine',
  rain: 'Rain',
  raindance: 'Rain',
  primordialsea: 'Heavy Rain',
  sand: 'Sand',
  sandstorm: 'Sand',
  snow: 'Snow',
  snowscape: 'Snow',
  hail: 'Hail',
};

const TERRAIN_MAP = {
  none: undefined,
  '': undefined,
  electric: 'Electric',
  electricterrain: 'Electric',
  grassy: 'Grassy',
  grassyterrain: 'Grassy',
  psychic: 'Psychic',
  psychicterrain: 'Psychic',
  misty: 'Misty',
  mistyterrain: 'Misty',
};

const STATUS_MAP = {
  '': '',
  none: '',
  brn: 'brn',
  par: 'par',
  psn: 'psn',
  tox: 'tox',
  slp: 'slp',
  frz: 'frz',
};

function normalizeEvs(rawEvs, format) {
  const src = rawEvs || {};
  const vals = {
    hp: Number(src.hp) || 0,
    atk: Number(src.atk) || 0,
    def: Number(src.def) || 0,
    spa: Number(src.spa) || 0,
    spd: Number(src.spd) || 0,
    spe: Number(src.spe) || 0,
  };
  const total = Object.values(vals).reduce((a, b) => a + b, 0);
  const maxVal = Math.max(...Object.values(vals));
  const isChampionsSp =
    toID(format) === 'gen9championsnationaldex' || (total > 0 && total <= 66 && maxVal <= 32);

  if (!isChampionsSp) {
    return vals;
  }
  const out = {};
  for (const [k, sp] of Object.entries(vals)) {
    out[k] = sp > 0 ? Math.min(252, Math.max(0, sp * 8 - 4)) : 0;
  }
  return out;
}

export function resolveSpeciesName(rawName, item = '') {
  let clean = String(rawName || '').replace(/-\*$/, '').trim();
  if (!clean) return 'Pikachu';

  if (clean === 'Gastrodon-West' || clean === 'Gastrodon-East') clean = 'Gastrodon';
  if (clean === 'Ogerpon-Teal') clean = 'Ogerpon';
  if (clean === 'Zamazenta' && toID(item) === 'rustedshield') clean = 'Zamazenta-Crowned';
  if (clean === 'Zacian' && toID(item) === 'rustedsword') clean = 'Zacian-Crowned';

  const exact = gen.species.get(toID(clean));
  if (exact) return exact.name;

  // Fallback to base species before hyphen
  const base = clean.split('-')[0];
  const baseHit = gen.species.get(toID(base));
  return baseHit ? baseHit.name : 'Pikachu';
}

function buildPokemon(spec, format) {
  const speciesName = resolveSpeciesName(spec.species, spec.item);
  const evs = normalizeEvs(spec.evs, format);
  const boosts = {};
  for (const stat of ['atk', 'def', 'spa', 'spd', 'spe']) {
    const v = Number(spec.boosts?.[stat]) || 0;
    if (v !== 0) boosts[stat] = Math.max(-6, Math.min(6, v));
  }

  const opts = {
    level: Number(spec.level) || 100,
    nature: spec.nature || 'Serious',
    evs,
    boosts,
    status: STATUS_MAP[toID(spec.status || '')] || '',
  };
  if (spec.item) opts.item = spec.item;
  if (spec.ability) opts.ability = spec.ability;

  const poke = new Pokemon(gen, speciesName, opts);
  const maxHp = poke.maxHP();
  const hpPct = spec.hpPct !== undefined && spec.hpPct !== null ? Number(spec.hpPct) : 100;
  const clampedPct = Math.max(1, Math.min(100, Number.isNaN(hpPct) ? 100 : hpPct));
  poke.originalCurHP = Math.max(1, Math.round((clampedPct / 100) * maxHp));
  return { poke, maxHp, hpPct: clampedPct };
}

function effectiveSpeed(poke, weatherName, tailwind) {
  let spe = poke.stats.spe;
  const stage = poke.boosts?.spe || 0;
  if (stage > 0) spe = Math.floor((spe * (2 + stage)) / 2);
  else if (stage < 0) spe = Math.floor((spe * 2) / (2 - stage));

  const itemId = toID(poke.item || '');
  const abId = toID(poke.ability || '');
  if (itemId === 'choicescarf') spe = Math.floor(spe * 1.5);
  if (itemId === 'ironball') spe = Math.floor(spe * 0.5);

  if (abId === 'sandrush' && weatherName === 'Sand') spe *= 2;
  if (abId === 'swiftswim' && (weatherName === 'Rain' || weatherName === 'Heavy Rain')) spe *= 2;
  if (abId === 'chlorophyll' && (weatherName === 'Sun' || weatherName === 'Harsh Sunshine')) spe *= 2;
  if (abId === 'slushrush' && (weatherName === 'Snow' || weatherName === 'Hail')) spe *= 2;

  if (tailwind) spe *= 2;
  if (poke.status === 'par') spe = Math.floor(spe * 0.5);
  return spe;
}

function calcOneMove(attackerPoke, defenderPoke, moveName, field, isCrit = false) {
  const cleanName = String(moveName || '').trim();
  if (!cleanName) return null;

  const moveData = gen.moves.get(toID(cleanName));
  if (!moveData) {
    return {
      move: cleanName,
      type: 'Normal',
      category: 'Status',
      bp: 0,
      minPct: 0,
      maxPct: 0,
      koText: 'Unknown move',
      tier: 'status',
      desc: cleanName,
    };
  }

  const move = new Move(gen, moveData.name, { isCrit: Boolean(isCrit) });
  if (move.category === 'Status') {
    return {
      move: move.name,
      type: move.type,
      category: 'Status',
      bp: 0,
      minPct: 0,
      maxPct: 0,
      koText: 'Status move',
      tier: 'status',
      desc: `${move.name} (Status)`,
    };
  }

  const res = calculate(gen, attackerPoke, defenderPoke, move, field);
  const [minDmg, maxDmg] = res.range();
  const defMax = defenderPoke.maxHP() || 1;
  const minPct = Math.round((minDmg / defMax) * 1000) / 10;
  const maxPct = Math.round((maxDmg / defMax) * 1000) / 10;

  let koText = '';
  let tier = 'chip';
  if (maxDmg === 0) {
    koText = 'Immune (0%)';
    tier = 'immune';
  } else {
    try {
      const ko = res.kochance(true);
      koText = ko?.text || `${minPct}–${maxPct}%`;
      if (ko?.n === 1) tier = 'ohko';
      else if (ko?.n === 2 || ko?.n === 3) tier = 'twohko';
      else tier = 'chip';
    } catch {
      koText = `${minPct}–${maxPct}%`;
      if (maxPct >= 100) tier = 'ohko';
      else if (maxPct >= 34) tier = 'twohko';
    }
  }

  let desc = `${move.name}: ${minPct}% - ${maxPct}%`;
  try {
    desc = res.fullDesc();
  } catch {
    // keep concise fallback
  }

  return {
    move: move.name,
    type: move.type,
    category: move.category,
    bp: move.bp || 0,
    minPct,
    maxPct,
    koText,
    tier,
    desc,
  };
}

export function calcMatchup({ attacker, defender, field = {}, format = 'gen9championsnationaldex' }) {
  const weather = WEATHER_MAP[toID(field.weather || '')];
  const terrain = TERRAIN_MAP[toID(field.terrain || '')];

  const aBuilt = buildPokemon(attacker || {}, format);
  const dBuilt = buildPokemon(defender || {}, format);

  const fieldAtoD = new Field({
    gameType: 'Singles',
    weather,
    terrain,
    attackerSide: {
      isSR: Boolean(field.ourSR),
      spikes: Number(field.ourSpikes) || 0,
      isReflect: Boolean(field.ourReflect),
      isLightScreen: Boolean(field.ourLightScreen),
      isTailwind: Boolean(field.ourTailwind),
    },
    defenderSide: {
      isSR: Boolean(field.oppSR),
      spikes: Number(field.oppSpikes) || 0,
      isReflect: Boolean(field.oppReflect),
      isLightScreen: Boolean(field.oppLightScreen),
      isTailwind: Boolean(field.oppTailwind),
    },
  });

  const fieldDtoA = new Field({
    gameType: 'Singles',
    weather,
    terrain,
    attackerSide: {
      isSR: Boolean(field.oppSR),
      spikes: Number(field.oppSpikes) || 0,
      isReflect: Boolean(field.oppReflect),
      isLightScreen: Boolean(field.oppLightScreen),
      isTailwind: Boolean(field.oppTailwind),
    },
    defenderSide: {
      isSR: Boolean(field.ourSR),
      spikes: Number(field.ourSpikes) || 0,
      isReflect: Boolean(field.ourReflect),
      isLightScreen: Boolean(field.ourLightScreen),
      isTailwind: Boolean(field.ourTailwind),
    },
  });

  const attackerMoves = (attacker?.moves || []).filter(Boolean).slice(0, 4);
  const defenderMoves = (defender?.moves || []).filter(Boolean).slice(0, 4);

  const outgoing = attackerMoves
    .map((m) => calcOneMove(aBuilt.poke, dBuilt.poke, m, fieldAtoD, Boolean(field.isCrit)))
    .filter(Boolean);

  const incoming = defenderMoves
    .map((m) => calcOneMove(dBuilt.poke, aBuilt.poke, m, fieldDtoA, Boolean(field.isCrit)))
    .filter(Boolean);

  const ourSpe = effectiveSpeed(aBuilt.poke, weather, Boolean(field.ourTailwind));
  const oppSpe = effectiveSpeed(dBuilt.poke, weather, Boolean(field.oppTailwind));

  return {
    attacker: {
      species: aBuilt.poke.name,
      types: aBuilt.poke.types,
      ability: aBuilt.poke.ability || '',
      item: aBuilt.poke.item || '',
      nature: aBuilt.poke.nature,
      maxHp: aBuilt.maxHp,
      hpPct: aBuilt.hpPct,
      stats: aBuilt.poke.stats,
      effectiveSpeed: ourSpe,
    },
    defender: {
      species: dBuilt.poke.name,
      types: dBuilt.poke.types,
      ability: dBuilt.poke.ability || '',
      item: dBuilt.poke.item || '',
      nature: dBuilt.poke.nature,
      maxHp: dBuilt.maxHp,
      hpPct: dBuilt.hpPct,
      stats: dBuilt.poke.stats,
      effectiveSpeed: oppSpe,
    },
    speedVerdict: ourSpe > oppSpe ? 'faster' : ourSpe < oppSpe ? 'slower' : 'tie',
    outgoing,
    incoming,
  };
}
