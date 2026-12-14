const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

// ================== Card & Hand Evaluator ==================
const SUITS = ['s', 'h', 'd', 'c'];
const SUIT_SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
const RANK_LABELS = {
  2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8',
  9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A'
};
const HAND_NAMES = [
  '高牌', '一对', '两对', '三条', '顺子',
  '同花', '葫芦', '四条', '同花顺', '皇家同花顺'
];

function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (let rank = 2; rank <= 14; rank++) {
      deck.push({ rank, suit, id: `${rank}${suit}` });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function evaluate5(cards) {
  const ranks = cards.map(c => c.rank).sort((a, b) => b - a);
  const isFlush = cards.every(c => c.suit === cards[0].suit);

  let isStraight = false;
  let straightHigh = 0;
  const uniqueRanks = [...new Set(ranks)];
  if (uniqueRanks.length === 5) {
    if (uniqueRanks[0] - uniqueRanks[4] === 4) {
      isStraight = true;
      straightHigh = uniqueRanks[0];
    } else if (
      uniqueRanks[0] === 14 && uniqueRanks[1] === 5 &&
      uniqueRanks[2] === 4 && uniqueRanks[3] === 3 && uniqueRanks[4] === 2
    ) {
      isStraight = true;
      straightHigh = 5;
    }
  }

  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return b[0] - a[0];
  });

  let cat = 0;
  let tie = [];
  if (isFlush && isStraight) {
    cat = straightHigh === 14 ? 9 : 8;
    tie = [straightHigh];
  } else if (groups[0][1] === 4) {
    cat = 7;
    tie = [groups[0][0], groups[1][0]];
  } else if (groups[0][1] === 3 && groups[1][1] === 2) {
    cat = 6;
    tie = [groups[0][0], groups[1][0]];
  } else if (isFlush) {
    cat = 5;
    tie = ranks;
  } else if (isStraight) {
    cat = 4;
    tie = [straightHigh];
  } else if (groups[0][1] === 3) {
    cat = 3;
    tie = [groups[0][0], groups[1][0], groups[2][0]];
  } else if (groups[0][1] === 2 && groups[1][1] === 2) {
    cat = 2;
    tie = [groups[0][0], groups[1][0], groups[2][0]];
  } else if (groups[0][1] === 2) {
    cat = 1;
    tie = [groups[0][0], groups[1][0], groups[2][0], groups[3][0]];
  } else {
    cat = 0;
    tie = ranks;
  }

  let score = cat;
  for (let i = 0; i < 5; i++) {
    score = score * 15 + (tie[i] || 0);
  }
  return { cat, tie, score, cards, name: HAND_NAMES[cat] };
}

function evaluateBestHand(cards) {
  if (cards.length < 5) {
    const sorted = [...cards].sort((a, b) => b.rank - a.rank);
    if (sorted.length === 2 && sorted[0].rank === sorted[1].rank) {
      return { cat: 1, name: `口袋对子 (${RANK_LABELS[sorted[0].rank]})`, cards: sorted, score: 0 };
    }
    return { cat: 0, name: sorted.length ? `高牌 (${RANK_LABELS[sorted[0].rank]})` : '', cards: sorted, score: 0 };
  }
  let best = null;
  const n = cards.length;
  for (let a = 0; a < n - 4; a++) {
    for (let b = a + 1; b < n - 3; b++) {
      for (let c = b + 1; c < n - 2; c++) {
        for (let d = c + 1; d < n - 1; d++) {
          for (let e = d + 1; e < n; e++) {
            const res = evaluate5([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (!best || res.score > best.score) best = res;
          }
        }
      }
    }
  }
  return best;
}

function describeHand(res) {
  if (!res) return '';
  const t = res.tie || [];
  switch (res.cat) {
    case 9: return '皇家同花顺';
    case 8: return `同花顺 (${RANK_LABELS[t[0]]}高)`;
    case 7: return `四条 (${RANK_LABELS[t[0]]})`;
    case 6: return `葫芦 (${RANK_LABELS[t[0]]}带${RANK_LABELS[t[1]]})`;
    case 5: return `同花 (${RANK_LABELS[t[0]]}高)`;
    case 4: return `顺子 (${RANK_LABELS[t[0]]}高)`;
    case 3: return `三条 (${RANK_LABELS[t[0]]})`;
    case 2: return `两对 (${RANK_LABELS[t[0]]}&${RANK_LABELS[t[1]]})`;
    case 1: return `一对 (${RANK_LABELS[t[0]]})`;
    default: return `高牌 (${RANK_LABELS[t[0]]})`;
  }
}

// ================== Room Management ==================
const rooms = new Map();

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(0, chars.length)];
  return rooms.has(code) ? genRoomCode() : code;
}

function createRoom(hostName, smallBlind = 10, startingChips = 1000) {
  const code = genRoomCode();
  const room = {
    code,
    smallBlind: Math.max(5, Number(smallBlind) || 10),
    bigBlind: Math.max(10, (Number(smallBlind) || 10) * 2),
    startingChips: Math.max(100, Number(startingChips) || 1000),
    players: [],
    hostId: null,
    dealerIdx: 0,
    sbIdx: -1,
    bbIdx: -1,
    deck: [],
    community: [],
    stage: 'lobby', // lobby, preflop, flop, turn, river, showdown
    currentTurn: -1,
    currentBet: 0,
    minRaise: 20,
    pots: [],
    winningCardIds: [],
    winnerIds: [],
    statusMsg: '等待玩家加入...',
    logs: [],
    handNumber: 0,
    runoutTimer: null
  };
  rooms.set(code, room);
  return room;
}

function addLog(room, text, emph = false) {
  room.logs.unshift({ text, emph });
  if (room.logs.length > 100) room.logs.pop();
}

function nextEligibleIdx(room, fromIdx, predicate) {
  const n = room.players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIdx + step) % n;
    if (predicate(room.players[idx])) return idx;
  }
  return -1;
}

function recomputePots(room) {
  const contributors = room.players.filter(p => p.totalHandBet > 0);
  if (contributors.length === 0) {
    room.pots = [{ amount: 0, eligibleIds: [] }];
    return;
  }
  const maxBet = Math.max(...contributors.map(p => p.totalHandBet));
  const allInLevels = room.players
    .filter(p => !p.folded && p.allIn && p.totalHandBet > 0)
    .map(p => p.totalHandBet);
  const levels = [...new Set([...allInLevels, maxBet])].sort((a, b) => a - b);

  const pots = [];
  let prevLevel = 0;

  for (const lvl of levels) {
    const slice = lvl - prevLevel;
    if (slice <= 0) continue;
    let potAmount = 0;
    const eligibleIds = [];
    for (const p of room.players) {
      if (p.totalHandBet > prevLevel) {
        potAmount += Math.min(p.totalHandBet - prevLevel, slice);
      }
      if (!p.folded && !p.sittingOut && (p.totalHandBet >= lvl || !p.allIn)) {
        eligibleIds.push(p.id);
      }
    }
    if (potAmount > 0) {
      const lastPot = pots[pots.length - 1];
      if (
        lastPot &&
        lastPot.eligibleIds.length === eligibleIds.length &&
        lastPot.eligibleIds.every((id, i) => id === eligibleIds[i])
      ) {
        lastPot.amount += potAmount;
      } else {
        pots.push({ amount: potAmount, eligibleIds });
      }
    }
    prevLevel = lvl;
  }
  room.pots = pots.length ? pots : [{ amount: 0, eligibleIds: [] }];
}

function startNewHand(room) {
  clearTimeout(room.runoutTimer);

  for (const p of room.players) {
    p.sittingOut = p.chips <= 0 || !p.connected;
  }

  const eligible = room.players.filter(p => !p.sittingOut);
  if (eligible.length < 2) {
    room.stage = 'lobby';
    room.statusMsg = '可用玩家不足 2 人，等待玩家加入或补充筹码。';
    broadcastRoom(room);
    return;
  }

  room.handNumber++;
  room.deck = createDeck();
  room.community = [];
  room.pots = [];
  room.winningCardIds = [];
  room.winnerIds = [];
  room.stage = 'preflop';
  room.currentBet = 0;
  room.minRaise = room.bigBlind;

  for (const p of room.players) {
    p.cards = [];
    p.bet = 0;
    p.totalHandBet = 0;
    p.folded = p.sittingOut;
    p.allIn = false;
    p.actedThisRound = false;
    p.lastAction = p.sittingOut ? (p.chips <= 0 ? '筹码归零' : '暂离') : '';
  }

  if (room.handNumber > 1) {
    room.dealerIdx = nextEligibleIdx(room, room.dealerIdx, p => !p.sittingOut);
  } else {
    room.dealerIdx = room.players.findIndex(p => !p.sittingOut);
  }

  if (eligible.length === 2) {
    room.sbIdx = room.dealerIdx;
    room.bbIdx = nextEligibleIdx(room, room.sbIdx, p => !p.sittingOut);
  } else {
    room.sbIdx = nextEligibleIdx(room, room.dealerIdx, p => !p.sittingOut);
    room.bbIdx = nextEligibleIdx(room, room.sbIdx, p => !p.sittingOut);
  }

  addLog(room, `--- 第 ${room.handNumber} 局开始 (庄家: ${room.players[room.dealerIdx].name}) ---`, true);

  postForcedBet(room, room.sbIdx, room.smallBlind, '小盲');
  postForcedBet(room, room.bbIdx, room.bigBlind, '大盲');
  room.currentBet = Math.max(room.players[room.sbIdx].bet, room.players[room.bbIdx].bet);
  room.minRaise = room.bigBlind;

  for (let r = 0; r < 2; r++) {
    for (let s = 1; s <= room.players.length; s++) {
      const idx = (room.dealerIdx + s) % room.players.length;
      if (!room.players[idx].sittingOut) {
        room.players[idx].cards.push(room.deck.pop());
      }
    }
  }

  room.currentTurn = nextEligibleIdx(room, room.bbIdx, p => !p.folded && !p.allIn);
  recomputePots(room);
  const turnP = room.players[room.currentTurn];
  room.statusMsg = turnP ? `轮到 ${turnP.name} 行动` : '准备中';
  broadcastRoom(room);
}

function postForcedBet(room, idx, amount, label) {
  const p = room.players[idx];
  const actual = Math.min(amount, p.chips);
  p.chips -= actual;
  p.bet += actual;
  p.totalHandBet += actual;
  if (p.chips === 0) {
    p.allIn = true;
    p.lastAction = `${label} All-In ${actual}`;
  } else {
    p.lastAction = `${label} ${actual}`;
  }
  addLog(room, `${p.name} 下${label} ${actual}`);
}

function applyAction(room, playerId, action, targetTotal = 0) {
  if (room.stage === 'lobby' || room.stage === 'showdown') return;
  const pIdx = room.players.findIndex(p => p.id === playerId);
  if (pIdx !== room.currentTurn) return;
  const p = room.players[pIdx];
  if (!p || p.folded || p.allIn) return;

  const toCall = Math.max(0, room.currentBet - p.bet);

  if (action === 'fold') {
    p.folded = true;
    p.actedThisRound = true;
    p.lastAction = '弃牌';
    addLog(room, `${p.name} 弃牌`);
  } else if (action === 'check') {
    if (toCall > 0) return;
    p.actedThisRound = true;
    p.lastAction = '过牌';
    addLog(room, `${p.name} 过牌`);
  } else if (action === 'call') {
    const pay = Math.min(toCall, p.chips);
    p.chips -= pay;
    p.bet += pay;
    p.totalHandBet += pay;
    p.actedThisRound = true;
    if (p.chips === 0) {
      p.allIn = true;
      p.lastAction = '跟注 All-In';
      addLog(room, `${p.name} 跟注 ${pay} (All-In)`);
    } else {
      p.lastAction = `跟注 ${pay}`;
      addLog(room, `${p.name} 跟注 ${pay}`);
    }
  } else if (action === 'raise' || action === 'allin') {
    const maxPossible = p.bet + p.chips;
    let desiredTotal = action === 'allin' ? maxPossible : Number(targetTotal);
    if (isNaN(desiredTotal)) return;
    desiredTotal = Math.min(desiredTotal, maxPossible);
    const minValid = Math.min(maxPossible, room.currentBet + room.minRaise);
    if (action === 'raise' && desiredTotal < minValid) desiredTotal = minValid;
    if (desiredTotal <= p.bet) return;

    const added = desiredTotal - p.bet;
    p.chips -= added;
    p.bet = desiredTotal;
    p.totalHandBet += added;
    p.actedThisRound = true;

    const raiseDelta = desiredTotal - room.currentBet;
    if (desiredTotal > room.currentBet) {
      const isFullRaise = raiseDelta >= room.minRaise || room.currentBet === 0;
      if (isFullRaise) {
        room.minRaise = Math.max(room.bigBlind, raiseDelta);
        for (const other of room.players) {
          if (other.id !== p.id && !other.folded && !other.allIn) {
            other.actedThisRound = false;
          }
        }
      }
      room.currentBet = desiredTotal;
    }

    if (p.chips === 0) {
      p.allIn = true;
      p.lastAction = `All-In ${p.bet}`;
      addLog(room, `${p.name} 全押 (总额 ${p.bet})`, true);
    } else if (toCall === 0) {
      p.lastAction = `下注 ${p.bet}`;
      addLog(room, `${p.name} 下注 ${p.bet}`);
    } else {
      p.lastAction = `加注到 ${p.bet}`;
      addLog(room, `${p.name} 加注到 ${p.bet}`);
    }
  }

  recomputePots(room);
  advanceAfterAction(room);
}

function advanceAfterAction(room) {
  const inHand = room.players.filter(p => !p.folded);
  if (inHand.length === 1) {
    const winner = inHand[0];
    const total = room.pots.reduce((s, pot) => s + pot.amount, 0);
    winner.chips += total;
    winner.lastAction = `赢得 ${total}`;
    room.winnerIds = [winner.id];
    room.stage = 'showdown';
    room.currentTurn = -1;
    room.statusMsg = `本局结束：${winner.name} 赢得底池 ${total} 筹码！`;
    addLog(room, `${winner.name} 赢得底池 ${total}（其余玩家弃牌）`, true);
    broadcastRoom(room);
    return;
  }

  const canAct = inHand.filter(p => !p.allIn);
  const needAction = canAct.filter(p => !p.actedThisRound || p.bet < room.currentBet);

  if (needAction.length === 0) {
    advanceStage(room);
    return;
  }

  room.currentTurn = nextEligibleIdx(
    room,
    room.currentTurn,
    p => !p.folded && !p.allIn && (!p.actedThisRound || p.bet < room.currentBet)
  );
  const nextP = room.players[room.currentTurn];
  room.statusMsg = `轮到 ${nextP.name} 行动`;
  broadcastRoom(room);
}

function advanceStage(room) {
  for (const p of room.players) {
    p.bet = 0;
    p.actedThisRound = false;
    if (!p.folded && !p.allIn && !p.sittingOut) p.lastAction = '';
  }
  room.currentBet = 0;
  room.minRaise = room.bigBlind;

  if (room.stage === 'preflop') {
    room.stage = 'flop';
    room.community.push(room.deck.pop(), room.deck.pop(), room.deck.pop());
    addLog(room, `翻牌: ${room.community.map(c => RANK_LABELS[c.rank] + SUIT_SYM[c.suit]).join(' ')}`);
  } else if (room.stage === 'flop') {
    room.stage = 'turn';
    room.community.push(room.deck.pop());
    addLog(room, `转牌: ${RANK_LABELS[room.community[3].rank] + SUIT_SYM[room.community[3].suit]}`);
  } else if (room.stage === 'turn') {
    room.stage = 'river';
    room.community.push(room.deck.pop());
    addLog(room, `河牌: ${RANK_LABELS[room.community[4].rank] + SUIT_SYM[room.community[4].suit]}`);
  } else if (room.stage === 'river') {
    resolveShowdown(room);
    return;
  }

  const canAct = room.players.filter(p => !p.folded && !p.allIn);
  if (canAct.length <= 1) {
    room.currentTurn = -1;
    room.statusMsg = '全押跑马中，正在发出剩余公共牌...';
    broadcastRoom(room);
    room.runoutTimer = setTimeout(() => advanceStage(room), 900);
    return;
  }

  room.currentTurn = nextEligibleIdx(room, room.dealerIdx, p => !p.folded && !p.allIn);
  room.statusMsg = `轮到 ${room.players[room.currentTurn].name} 行动`;
  broadcastRoom(room);
}

function resolveShowdown(room) {
  room.stage = 'showdown';
  room.currentTurn = -1;
  const evalMap = new Map();
  for (const p of room.players) {
    if (!p.folded) {
      evalMap.set(p.id, evaluateBestHand([...p.cards, ...room.community]));
    }
  }

  const winnerSet = new Set();
  const winCardsSet = new Set();
  const summaryParts = [];

  room.pots.forEach((pot, potIdx) => {
    if (pot.amount <= 0 || pot.eligibleIds.length === 0) return;
    let bestScore = -1;
    let winners = [];
    for (const id of pot.eligibleIds) {
      const ev = evalMap.get(id);
      if (!ev) continue;
      if (ev.score > bestScore) {
        bestScore = ev.score;
        winners = [id];
      } else if (ev.score === bestScore) {
        winners.push(id);
      }
    }

    const share = Math.floor(pot.amount / winners.length);
    let remainder = pot.amount - share * winners.length;

    const orderedWinners = [...winners].sort((a, b) => {
      const idxA = room.players.findIndex(p => p.id === a);
      const idxB = room.players.findIndex(p => p.id === b);
      const distA = (idxA - room.dealerIdx - 1 + room.players.length) % room.players.length;
      const distB = (idxB - room.dealerIdx - 1 + room.players.length) % room.players.length;
      return distA - distB;
    });

    for (const wId of orderedWinners) {
      const extra = remainder > 0 ? 1 : 0;
      if (remainder > 0) remainder--;
      const won = share + extra;
      const wp = room.players.find(p => p.id === wId);
      wp.chips += won;
      wp.lastAction = `赢 ${won}`;
      winnerSet.add(wId);
      for (const c of evalMap.get(wId).cards) winCardsSet.add(c.id);
    }

    const potLabel = room.pots.length > 1 ? (potIdx === 0 ? '主池' : `边池${potIdx}`) : '底池';
    const winNames = orderedWinners.map(id => {
      const p = room.players.find(x => x.id === id);
      return `${p.name}(${describeHand(evalMap.get(id))})`;
    }).join('、');
    const msg = `${potLabel} ${pot.amount}: ${winNames}`;
    summaryParts.push(msg);
    addLog(room, `摊牌 ${msg}`, true);
  });

  room.winnerIds = [...winnerSet];
  room.winningCardIds = [...winCardsSet];
  room.statusMsg = `摊牌结果：${summaryParts.join(' ｜ ')}`;
  broadcastRoom(room);
}

// ================== State Serialization (Hide Hole Cards!) ==================
function buildClientState(room, viewerId) {
  const showAll = room.stage === 'showdown' && room.players.filter(p => !p.folded).length > 1;
  const viewer = room.players.find(p => p.id === viewerId);
  let myBestHand = '';
  if (viewer && viewer.cards.length === 2 && !viewer.folded) {
    const ev = evaluateBestHand([...viewer.cards, ...room.community]);
    myBestHand = room.community.length >= 3 ? describeHand(ev) : ev.name;
  }

  return {
    type: 'state_update',
    roomCode: room.code,
    hostId: room.hostId,
    myId: viewerId,
    smallBlind: room.smallBlind,
    bigBlind: room.bigBlind,
    startingChips: room.startingChips,
    stage: room.stage,
    handNumber: room.handNumber,
    dealerIdx: room.dealerIdx,
    sbIdx: room.sbIdx,
    bbIdx: room.bbIdx,
    currentTurn: room.currentTurn,
    currentBet: room.currentBet,
    minRaise: room.minRaise,
    community: room.community,
    pots: room.pots,
    winningCardIds: room.winningCardIds,
    winnerIds: room.winnerIds,
    statusMsg: room.statusMsg,
    myBestHand,
    logs: room.logs.slice(0, 50),
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      chips: p.chips,
      bet: p.bet,
      folded: p.folded,
      allIn: p.allIn,
      sittingOut: p.sittingOut,
      connected: p.connected,
      lastAction: p.lastAction,
      cards: (p.id === viewerId || (showAll && !p.folded))
        ? p.cards
        : p.cards.map(() => null)
    }))
  };
}

function broadcastRoom(room) {
  for (const p of room.players) {
    if (p.ws && p.ws.readyState === 1) {
      p.ws.send(JSON.stringify(buildClientState(room, p.id)));
    }
  }
}

// ================== HTTP + WebSocket Server ==================
const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];
  if (urlPath === '/' || urlPath === '/index.html') {
    const filePath = path.join(__dirname, 'public', 'index.html');
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(500);
        res.end('Internal Error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

const wss = new WebSocketServer({ server });

wss.on('connection', ws => {
  let boundRoom = null;
  let boundPlayer = null;

  ws.on('message', raw => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'create_room') {
      const name = String(msg.name || '房主').trim().slice(0, 14) || '房主';
      const room = createRoom(name, msg.smallBlind, msg.startingChips);
      const player = {
        id: crypto.randomUUID(),
        token: crypto.randomUUID(),
        name,
        chips: room.startingChips,
        cards: [],
        bet: 0,
        totalHandBet: 0,
        folded: false,
        allIn: false,
        sittingOut: false,
        actedThisRound: false,
        connected: true,
        lastAction: '',
        ws
      };
      room.players.push(player);
      room.hostId = player.id;
      boundRoom = room;
      boundPlayer = player;
      ws.send(JSON.stringify({ type: 'joined', roomCode: room.code, playerId: player.id, token: player.token }));
      broadcastRoom(room);
    }

    else if (msg.type === 'join_room') {
      const code = String(msg.roomCode || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        ws.send(JSON.stringify({ type: 'error', message: `未找到房间 ${code}` }));
        return;
      }

      // Check reconnect by token
      if (msg.token) {
        const existing = room.players.find(p => p.token === msg.token);
        if (existing) {
          existing.ws = ws;
          existing.connected = true;
          boundRoom = room;
          boundPlayer = existing;
          ws.send(JSON.stringify({ type: 'joined', roomCode: room.code, playerId: existing.id, token: existing.token }));
          broadcastRoom(room);
          return;
        }
      }

      if (room.players.length >= 6) {
        ws.send(JSON.stringify({ type: 'error', message: '房间已满（最多 6 人）' }));
        return;
      }

      const name = String(msg.name || `玩家${room.players.length + 1}`).trim().slice(0, 14);
      const inGame = room.stage !== 'lobby' && room.stage !== 'showdown';
      const player = {
        id: crypto.randomUUID(),
        token: crypto.randomUUID(),
        name,
        chips: room.startingChips,
        cards: [],
        bet: 0,
        totalHandBet: 0,
        folded: inGame,
        allIn: false,
        sittingOut: inGame,
        actedThisRound: false,
        connected: true,
        lastAction: inGame ? '等待下局' : '',
        ws
      };
      room.players.push(player);
      boundRoom = room;
      boundPlayer = player;
      addLog(room, `${player.name} 加入了房间`);
      ws.send(JSON.stringify({ type: 'joined', roomCode: room.code, playerId: player.id, token: player.token }));
      broadcastRoom(room);
    }

    else if (msg.type === 'start_game' || msg.type === 'next_hand') {
      if (!boundRoom || !boundPlayer) return;
      if (boundRoom.hostId !== boundPlayer.id) {
        ws.send(JSON.stringify({ type: 'error', message: '仅房主可以开始下一局' }));
        return;
      }
      startNewHand(boundRoom);
    }

    else if (msg.type === 'action') {
      if (!boundRoom || !boundPlayer) return;
      applyAction(boundRoom, boundPlayer.id, msg.action, msg.targetTotal);
    }

    else if (msg.type === 'rebuy') {
      if (!boundRoom || !boundPlayer) return;
      if (boundPlayer.chips <= 0) {
        boundPlayer.chips += boundRoom.startingChips;
        boundPlayer.sittingOut = boundRoom.stage !== 'lobby' && boundRoom.stage !== 'showdown';
        addLog(boundRoom, `${boundPlayer.name} 补充了 ${boundRoom.startingChips} 筹码`, true);
        broadcastRoom(boundRoom);
      }
    }
  });

  ws.on('close', () => {
    if (!boundRoom || !boundPlayer) return;
    boundPlayer.connected = false;
    boundPlayer.ws = null;
    addLog(boundRoom, `${boundPlayer.name} 断开连接`);

    // If it's their turn mid-hand, auto-fold so the table isn't stuck
    const idx = boundRoom.players.findIndex(p => p.id === boundPlayer.id);
    if (
      boundRoom.stage !== 'lobby' &&
      boundRoom.stage !== 'showdown' &&
      idx === boundRoom.currentTurn
    ) {
      applyAction(boundRoom, boundPlayer.id, 'fold');
    } else {
      broadcastRoom(boundRoom);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Texas Hold'em online server running at http://localhost:${PORT}`);
});
