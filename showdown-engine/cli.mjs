#!/usr/bin/env node
import fs from 'node:fs';

const BASE = process.env.SHOWDOWN_ENGINE_URL || 'http://127.0.0.1:8787';

async function api(method, pathname, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(`${BASE}${pathname}`, opts);
  const data = await resp.json();
  if (!resp.ok && !data.message && !data.error) {
    throw new Error(`HTTP ${resp.status}`);
  }
  return data;
}

function fmtBoosts(b) {
  if (!b) return '';
  const parts = Object.entries(b)
    .filter(([, v]) => v && v !== 0)
    .map(([k, v]) => `${v > 0 ? '+' : ''}${v}${k}`);
  return parts.length ? ` [${parts.join(' ')}]` : '';
}

function formatCompactBattle(res) {
  const b = res?.battle;
  if (!b) return JSON.stringify(res);
  const lines = [];
  lines.push(
    `ROOM=${b.roomId} | T${b.turn} | phase=${b.phase} | reason=${res.reason || 'state'}${b.ended ? ` | WINNER=${b.winner || 'tie'}` : ''}`
  );
  if (b.lastError) lines.push(`ERR: ${b.lastError}`);

  const w = b.field?.weather?.name && b.field.weather.name !== 'none' ? `W:${b.field.weather.name}` : '';
  const eff = Object.keys(b.field?.effects || {}).join(',');
  const ourC = Object.entries(b.field?.ourSideConditions || {}).map(([k, v]) => `${k}${v > 1 ? `x${v}` : ''}`).join(',');
  const oppC = Object.entries(b.field?.oppSideConditions || {}).map(([k, v]) => `${k}${v > 1 ? `x${v}` : ''}`).join(',');
  const fParts = [w, eff && `F:${eff}`, ourC && `Our:${ourC}`, oppC && `Opp:${oppC}`].filter(Boolean);
  if (fParts.length) lines.push(`FIELD: ${fParts.join(' | ')}`);

  if (b.phase === 'teampreview') {
    lines.push(`OURS: ${(b.preview?.ours || []).map((s, i) => `${i + 1}:${s}`).join(', ')}`);
    lines.push(`OPP:  ${(b.preview?.opponent || []).join(', ')}`);
    return lines.join('\n');
  }

  const ours = b.active?.ours;
  const opp = b.active?.opponent;
  if (ours || opp) {
    const oStr = ours ? `${ours.species} ${ours.hpPct}%${ours.status ? ` ${ours.status}` : ''}${fmtBoosts(ours.boosts)}` : '?';
    const eStr = opp ? `${opp.species} ${opp.hpPct}%${opp.status ? ` ${opp.status}` : ''}${fmtBoosts(opp.boosts)}` : '?';
    lines.push(`ACTIVE: ${oStr}  VS  ${eStr}`);
  }

  const moves = (b.actionOptions?.moves || [])
    .map((m) => `${m.slot}:${m.move}${m.disabled ? '(X)' : `(${m.pp})`}`)
    .join(' | ');
  if (moves) {
    lines.push(`MOVES${b.actionOptions?.canMegaEvo ? ' [CAN MEGA]' : ''}${b.actionOptions?.trapped ? ' [TRAPPED]' : ''}: ${moves}`);
  }

  const bench = (b.ourTeam || [])
    .map((m) => {
      const sp = String(m.details || '').split(',')[0];
      const cond = m.condition === '0 fnt' ? 'FNT' : m.condition;
      return `${m.slot}:${sp}${m.active ? '*' : ''}(${cond})`;
    })
    .join(' | ');
  if (bench) lines.push(`TEAM: ${bench}`);

  const oppRev = (b.oppRevealed || [])
    .map((p) => {
      const st = p.fainted ? 'FNT' : `${p.hpPct}%${p.status ? ` ${p.status}` : ''}`;
      const mv = p.moves?.length ? `[${p.moves.join('/')}]` : '';
      return `${p.species}(${st})${mv}`;
    })
    .join(' | ');
  if (oppRev) lines.push(`OPP: ${oppRev}`);

  const lastTurn = (b.recentTurns || []).filter((t) => (t.events || []).length > 0).slice(-1)[0];
  if (lastTurn) {
    lines.push(`LAST(T${lastTurn.turn}): ${lastTurn.events.map((e) => e.trim()).join('; ')}`);
  }

  return lines.join('\n');
}

const [, , cmd, ...args] = process.argv;

async function main() {
  if (!cmd || cmd === 'status') {
    console.log(JSON.stringify(await api('GET', '/status'), null, 2));
    return;
  }

  if (cmd === 'teams') {
    console.log(JSON.stringify(await api('GET', '/teams'), null, 2));
    return;
  }

  if (cmd === 'set-team') {
    const target = args[0] || 'latest';
    const body =
      target === 'latest' || target === 'random-older'
        ? { mode: target, teamId: null }
        : { mode: 'specific', teamId: target };
    console.log(JSON.stringify(await api('POST', '/config', body), null, 2));
    return;
  }

  if (cmd === 'set-pilot') {
    const pilotMode = args[0] === 'manual' ? 'manual' : 'local-ai';
    console.log(JSON.stringify(await api('POST', '/config', { pilotMode }), null, 2));
    return;
  }

  if (cmd === 'validate') {
    const target = args[0] || 'all';
    const formatArg = args[1];
    if (target === 'all') {
      const { teams } = await api('GET', '/teams');
      const results = [];
      for (const t of teams) {
        const r = await api('POST', '/validate', { teamId: t.id, format: t.format });
        results.push({ id: t.id, name: t.name, format: t.format, valid: r.valid, message: r.message });
      }
      console.log(JSON.stringify(results, null, 2));
      return;
    }
    if (fs.existsSync(target)) {
      const paste = fs.readFileSync(target, 'utf8');
      console.log(
        JSON.stringify(
          await api('POST', '/validate', { paste, format: formatArg || 'gen9championsnationaldex' }),
          null,
          2
        )
      );
      return;
    }
    console.log(
      JSON.stringify(
        await api('POST', '/validate', { teamId: target, format: formatArg }),
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'add-team') {
    const [name, pasteFile, format = 'gen9championsnationaldex'] = args;
    if (!name || !pasteFile) {
      console.error('Usage: node cli.mjs add-team "<Team Name>" <paste-file> [format]');
      process.exit(1);
    }
    const paste = fs.readFileSync(pasteFile, 'utf8');
    console.log(JSON.stringify(await api('POST', '/add-team', { name, paste, format }), null, 2));
    return;
  }

  if (cmd === 'state') {
    const compact = args.includes('--compact');
    const roomArg = args.find((a) => !a.startsWith('--')) || '';
    const room = roomArg ? `?room=${encodeURIComponent(roomArg)}` : '';
    const res = await api('GET', `/state${room}`);
    console.log(compact ? formatCompactBattle(res) : JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'wait') {
    const compact = args.includes('--compact');
    const timeoutIdx = args.indexOf('--timeout');
    const roomIdx = args.indexOf('--room');
    const timeoutSec =
      timeoutIdx >= 0
        ? parseInt(args[timeoutIdx + 1] || '120', 10)
        : parseInt(args.find((a) => /^\d+$/.test(a)) || '120', 10);
    const room = roomIdx >= 0 ? args[roomIdx + 1] : '';
    const qs = new URLSearchParams({ timeoutMs: String(timeoutSec * 1000) });
    if (room) qs.set('room', room);
    const res = await api('GET', `/wait?${qs.toString()}`);
    console.log(compact ? formatCompactBattle(res) : JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'act') {
    const choice = args[0];
    const noWait = args.includes('--no-wait');
    const compact = args.includes('--compact');
    const roomIdx = args.indexOf('--room');
    const roomId = roomIdx >= 0 ? args[roomIdx + 1] : '';
    const timeoutIdx = args.indexOf('--timeout');
    const timeoutMs = (timeoutIdx >= 0 ? parseInt(args[timeoutIdx + 1], 10) : 120) * 1000;
    const res = await api('POST', '/act', {
      choice,
      roomId,
      waitNext: !noWait,
      timeoutMs,
    });
    console.log(compact ? formatCompactBattle(res) : JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'chat') {
    const message = args[0];
    const roomIdx = args.indexOf('--room');
    const roomId = roomIdx >= 0 ? args[roomIdx + 1] : (args[1] && !args[1].startsWith('--') ? args[1] : '');
    console.log(JSON.stringify(await api('POST', '/chat', { message, roomId }), null, 2));
    return;
  }

  if (cmd === 'reconnect') {
    console.log(JSON.stringify(await api('POST', '/reconnect', {}), null, 2));
    return;
  }

  if (cmd === 'events') {
    console.log(JSON.stringify(await api('GET', '/events'), null, 2));
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
