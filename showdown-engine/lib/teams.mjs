import fs from 'node:fs';
import path from 'node:path';

export function toID(text) {
  if (typeof text !== 'string' && typeof text !== 'number') return '';
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

const STAT_IDS = {
  HP: 'hp', hp: 'hp',
  Atk: 'atk', atk: 'atk',
  Def: 'def', def: 'def',
  SpA: 'spa', spa: 'spa', SAtk: 'spa', Spc: 'spa',
  SpD: 'spd', spd: 'spd', SDef: 'spd',
  Spe: 'spe', spe: 'spe', Spd: 'spe',
};

export function parsePaste(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const team = [];
  let curSet = null;

  for (let rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('===') || line.startsWith('#')) {
      curSet = null;
      continue;
    }
    if (!curSet) {
      curSet = {
        name: '',
        species: '',
        item: '',
        ability: '',
        moves: [],
        nature: '',
        evs: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 },
        ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
        gender: '',
        shiny: false,
        level: 100,
        happiness: undefined,
        pokeball: '',
        hpType: '',
        gigantamax: false,
        dynamaxLevel: undefined,
        teraType: '',
      };
      team.push(curSet);

      const atIndex = line.lastIndexOf(' @ ');
      if (atIndex !== -1) {
        curSet.item = line.slice(atIndex + 3).trim();
        if (toID(curSet.item) === 'noitem') curSet.item = '';
        line = line.slice(0, atIndex).trim();
      }
      if (line.endsWith(' (M)')) {
        curSet.gender = 'M';
        line = line.slice(0, -4).trim();
      } else if (line.endsWith(' (F)')) {
        curSet.gender = 'F';
        line = line.slice(0, -4).trim();
      }
      const parenIndex = line.lastIndexOf(' (');
      if (line.endsWith(')') && parenIndex !== -1) {
        curSet.species = line.slice(parenIndex + 2, -1).trim();
        curSet.name = line.slice(0, parenIndex).trim();
      } else {
        curSet.species = line.trim();
        curSet.name = '';
      }
    } else if (line.startsWith('Ability: ')) {
      curSet.ability = line.slice(9).trim();
    } else if (line.startsWith('Trait: ')) {
      curSet.ability = line.slice(7).trim();
    } else if (line === 'Shiny: Yes') {
      curSet.shiny = true;
    } else if (line.startsWith('Level: ')) {
      curSet.level = parseInt(line.slice(7).trim(), 10) || 100;
    } else if (line.startsWith('Happiness: ')) {
      curSet.happiness = parseInt(line.slice(11).trim(), 10);
    } else if (line.startsWith('Pokeball: ')) {
      curSet.pokeball = line.slice(10).trim();
    } else if (line.startsWith('Hidden Power: ')) {
      curSet.hpType = line.slice(14).trim();
    } else if (line.startsWith('Tera Type: ')) {
      curSet.teraType = line.slice(11).trim();
    } else if (line.startsWith('Dynamax Level: ')) {
      curSet.dynamaxLevel = parseInt(line.slice(15).trim(), 10);
    } else if (line === 'Gigantamax: Yes') {
      curSet.gigantamax = true;
    } else if (line.startsWith('EVs: ')) {
      for (const part of line.slice(5).split('/')) {
        const trimmed = part.trim();
        const sp = trimmed.indexOf(' ');
        if (sp === -1) continue;
        const val = parseInt(trimmed.slice(0, sp), 10);
        const stat = STAT_IDS[trimmed.slice(sp + 1).trim()];
        if (stat && !Number.isNaN(val)) curSet.evs[stat] = val;
      }
    } else if (line.startsWith('IVs: ')) {
      for (const part of line.slice(5).split('/')) {
        const trimmed = part.trim();
        const sp = trimmed.indexOf(' ');
        if (sp === -1) continue;
        const val = parseInt(trimmed.slice(0, sp), 10);
        const stat = STAT_IDS[trimmed.slice(sp + 1).trim()];
        if (stat && !Number.isNaN(val)) curSet.ivs[stat] = val;
      }
    } else if (line.endsWith(' Nature')) {
      curSet.nature = line.slice(0, -7).trim();
    } else if (line.startsWith('- ') || line.startsWith('~ ')) {
      let move = line.slice(2).trim();
      if (move.includes(' / ')) {
        move = move.split(' / ')[0].trim();
      }
      curSet.moves.push(move);
    }
  }

  return team;
}

export function packTeam(team) {
  if (!team || !team.length) return '';
  let buf = '';
  for (let i = 0; i < team.length; i++) {
    const set = team[i];
    if (buf) buf += ']';
    let hasHP = false;

    // 1. name
    buf += set.name || set.species;

    // 2. species
    const id = toID(set.species);
    buf += '|' + (toID(set.name || set.species) === id ? '' : id);

    // 3. item
    buf += '|' + toID(set.item);

    // 4. ability
    buf += '|' + toID(set.ability);

    // 5. moves
    buf += '|';
    if (set.moves) {
      for (let j = 0; j < set.moves.length; j++) {
        const moveid = toID(set.moves[j]);
        if (j && !moveid) continue;
        buf += (j ? ',' : '') + moveid;
        if (moveid.startsWith('hiddenpower') && moveid.length > 11) hasHP = true;
      }
    }

    // 6. nature
    buf += '|' + (set.nature || '');

    // 7. evs (works for both standard EVs and Champions Stat Points)
    let evs = '|';
    if (set.evs) {
      evs =
        '|' +
        (set.evs.hp || '') +
        ',' +
        (set.evs.atk || '') +
        ',' +
        (set.evs.def || '') +
        ',' +
        (set.evs.spa || '') +
        ',' +
        (set.evs.spd || '') +
        ',' +
        (set.evs.spe || '');
    }
    if (evs === '|,,,,,') {
      buf += '|';
    } else {
      buf += evs;
    }

    // 8. gender
    buf += '|' + (set.gender || '');

    // 9. ivs
    let ivs = '|';
    if (set.ivs) {
      const ivStr = (v) => (v === 31 || v === undefined ? '' : v);
      ivs =
        '|' +
        ivStr(set.ivs.hp) +
        ',' +
        ivStr(set.ivs.atk) +
        ',' +
        ivStr(set.ivs.def) +
        ',' +
        ivStr(set.ivs.spa) +
        ',' +
        ivStr(set.ivs.spd) +
        ',' +
        ivStr(set.ivs.spe);
    }
    if (ivs === '|,,,,,') {
      buf += '|';
    } else {
      buf += ivs;
    }

    // 10. shiny
    buf += '|' + (set.shiny ? 'S' : '');

    // 11. level
    buf += '|' + (set.level && set.level !== 100 ? set.level : '');

    // 12. happiness & misc
    buf += '|' + (set.happiness !== undefined && set.happiness !== 255 ? set.happiness : '');
    if (
      set.pokeball ||
      (set.hpType && !hasHP) ||
      set.gigantamax ||
      (set.dynamaxLevel !== undefined && set.dynamaxLevel !== 10) ||
      set.teraType
    ) {
      buf += ',' + (set.hpType || '');
      buf += ',' + toID(set.pokeball);
      buf += ',' + (set.gigantamax ? 'G' : '');
      buf += ',' + (set.dynamaxLevel !== undefined && set.dynamaxLevel !== 10 ? set.dynamaxLevel : '');
      buf += ',' + (set.teraType || '');
    }
  }
  return buf;
}

export function loadVault(vaultDir) {
  const manifestPath = path.join(vaultDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const teams = manifest.teams.map((entry) => {
    const filePath = path.join(vaultDir, entry.file);
    const paste = fs.readFileSync(filePath, 'utf8').trim();
    const sets = parsePaste(paste);
    const packed = packTeam(sets);
    const pokemon = sets.map((s) => s.species);
    return {
      ...entry,
      filePath,
      paste,
      sets,
      packed,
      pokemon,
    };
  });

  const championsUsed = new Set();
  for (const t of teams) {
    if (t.format === 'gen9championsnationaldex') {
      for (const mon of t.pokemon) {
        championsUsed.add(mon);
      }
    }
  }

  return {
    teams,
    championsUsedSpecies: [...championsUsed],
  };
}

export function addSquadToVault(vaultDir, { id, name, format = 'gen9championsnationaldex', paste, requireUniqueChampions = true }) {
  const vault = loadVault(vaultDir);
  const sets = parsePaste(paste);
  if (sets.length !== 6) {
    throw new Error(`Expected 6 Pokemon in paste, parsed ${sets.length}`);
  }
  const usedIds = new Set(vault.championsUsedSpecies.map(toID));
  if (format === 'gen9championsnationaldex' && requireUniqueChampions) {
    const dupes = sets.map((s) => s.species).filter((sp) => usedIds.has(toID(sp)));
    if (dupes.length) {
      throw new Error(`Duplicate Champions NatDex species already used in earlier squads: ${dupes.join(', ')}`);
    }
  }
  const champTeams = vault.teams.filter((t) => t.format === format);
  const squadNumber = champTeams.length + 1;
  const slug = id || `${String(squadNumber).padStart(2, '0')}-${toID(name).slice(0, 24) || 'squad'}`;
  const file = `${slug}.txt`;
  fs.writeFileSync(path.join(vaultDir, file), paste.trim() + '\n');

  const manifestPath = path.join(vaultDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const existingIdx = manifest.teams.findIndex((t) => t.id === slug);
  const meta = { id: slug, squadNumber, name, format, file };
  if (existingIdx >= 0) {
    manifest.teams[existingIdx] = meta;
  } else {
    manifest.teams.push(meta);
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return loadVault(vaultDir).teams.find((t) => t.id === slug);
}

