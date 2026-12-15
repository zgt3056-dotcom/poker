const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '262626';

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
const ALLIN_CAP = { preflop: 24, flop: 18, turn: 12, river: 0 };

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
  let isStraight = false, straightHigh = 0;
  const uniq = [...new Set(ranks)];
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) { isStraight = true; straightHigh = uniq[0]; }
    else if (uniq[0] === 14 && uniq[1] === 5 && uniq[2] === 4 && uniq[3] === 3 && uniq[4] === 2) {
      isStraight = true; straightHigh = 5;
    }
  }
  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => b[1] !== a[1] ? b[1] - a[1] : b[0] - a[0]);

  let cat = 0, tie = [];
  if (isFlush && isStraight) { cat = straightHigh === 14 ? 9 : 8; tie = [straightHigh]; }
  else if (groups[0][1] === 4) { cat = 7; tie = [groups[0][0], groups[1][0]]; }
  else if (groups[0][1] === 3 && groups[1][1] === 2) { cat = 6; tie = [groups[0][0], groups[1][0]]; }
  else if (isFlush) { cat = 5; tie = ranks; }
  else if (isStraight) { cat = 4; tie = [straightHigh]; }
  else if (groups[0][1] === 3) { cat = 3; tie = [groups[0][0], groups[1][0], groups[2][0]]; }
  else if (groups[0][1] === 2 && groups[1][1] === 2) { cat = 2; tie = [groups[0][0], groups[1][0], groups[2][0]]; }
  else if (groups[0][1] === 2) { cat = 1; tie = [groups[0][0], groups[1][0], groups[2][0], groups[3][0]]; }
  else { cat = 0; tie = ranks; }

  let score = cat;
  for (let i = 0; i < 5; i++) score = score * 15 + (tie[i] || 0);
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
  for (let a = 0; a < n - 4; a++)
    for (let b = a + 1; b < n - 3; b++)
      for (let c = b + 1; c < n - 2; c++)
        for (let d = c + 1; d < n - 1; d++)
          for (let e = d + 1; e < n; e++) {
            const res = evaluate5([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (!best || res.score > best.score) best = res;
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

function getCurrentHandScore(room, p) {
  if (room.community.length >= 3) {
    return evaluateBestHand([...p.cards, ...room.community]).score;
  }
  const r1 = Math.max(p.cards[0].rank, p.cards[1].rank);
  const r2 = Math.min(p.cards[0].rank, p.cards[1].rank);
  return (r1 === r2 ? 1 : 0) * 1000 + r1 * 20 + r2;
}

// ================== Room Management ==================
const rooms = new Map();

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(0, chars.length)];
  return rooms.has(code) ? genRoomCode() : code;
}

function createRoom() {
  const code = genRoomCode();
  const room = {
    code,
    players: [],
    hostId: null,
    dealerIdx: 0,
    deck: [],
    community: [],
    boards: [],
    boardWinners: [],
    revealedBoardsCount: 0,
    newlyDealtIds: [],
    stage: 'lobby',
    currentTurn: -1,
    currentBet: 0,
    allInActive: false,
    pot: 0,
    votes: new Map(),
    winningCardIds: [],
    winnerIds: [],
    statusMsg: '等待玩家加入...',
    logs: [],
    handNumber: 0,
    hasHalvedBill: false,
    runoutTimer: null,
    lastEvent: null
  };
  rooms.set(code, room);
  return room;
}

function addLog(room, text, emph = false) {
  room.logs.unshift({ text, emph });
  if (room.logs.length > 100) room.logs.pop();
}

function nextEligibleIdx(room, fromIdx, pred) {
  const n = room.players.length;
  if (n === 0) return -1;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIdx + step) % n;
    if (pred(room.players[idx])) return idx;
  }
  return -1;
}

function startNewHand(room) {
  clearTimeout(room.runoutTimer);

  for (const p of room.players) {
    clearTimeout(p.disconnectTimer);
    p.sittingOut = !p.connected;
  }
  const eligible = room.players.filter(p => !p.sittingOut);
  if (eligible.length < 2) {
    room.stage = 'lobby';
    room.statusMsg = '在线玩家不足 2 人，等待朋友加入...';
    broadcastRoom(room);
    return;
  }

  room.handNumber++;
  room.hasHalvedBill = false;
  room.deck = createDeck();
  room.community = [];
  room.boards = [];
  room.boardWinners = [];
  room.revealedBoardsCount = 0;
  room.newlyDealtIds = [];
  room.winningCardIds = [];
  room.winnerIds = [];
  room.stage = 'preflop';
  room.currentBet = 0;
  room.allInActive = false;
  room.pot = 0;
  room.votes = new Map();

  if (room.handNumber > 1) {
    room.dealerIdx = nextEligibleIdx(room, room.dealerIdx, p => !p.sittingOut);
  } else {
    room.dealerIdx = room.players.findIndex(p => !p.sittingOut);
  }

  for (const p of room.players) {
    p.cards = [];
    p.bet = 0;
    p.totalContributed = p.sittingOut ? 0 : 1;
    p.folded = p.sittingOut;
    p.allIn = false;
    p.actedThisRound = false;
    p.lastAction = p.sittingOut ? '暂离' : '底注 1';
    if (!p.sittingOut) room.pot += 1;
  }

  addLog(room, `--- 第 ${room.handNumber} 局 (庄家: ${room.players[room.dealerIdx].name}，每人丢 1 进底池) ---`, true);

  for (let r = 0; r < 2; r++) {
    for (let s = 1; s <= room.players.length; s++) {
      const idx = (room.dealerIdx + s) % room.players.length;
      if (!room.players[idx].sittingOut) {
        room.players[idx].cards.push(room.deck.pop());
      }
    }
  }

  room.currentTurn = nextEligibleIdx(room, room.dealerIdx, p => !p.folded && !p.allIn);
  const turnP = room.players[room.currentTurn];
  room.statusMsg = turnP ? `轮到 ${turnP.name} 行动` : '准备中';
  room.lastEvent = { id: Date.now() + Math.random(), type: 'ante' };
  broadcastRoom(room);
}

function settleHandLedger(room, winTotals) {
  room.hasHalvedBill = false;
  for (const p of room.players) {
    if (p.sittingOut) continue;
    const won = winTotals.get(p.id) || 0;
    p.chips = Number((p.chips + (won - p.totalContributed)).toFixed(2));
  }
}

function applyAction(room, playerId, action, betVal = 0) {
  if (['lobby', 'showdown', 'choose_runs', 'running_out'].includes(room.stage)) return;
  const pIdx = room.players.findIndex(p => p.id === playerId);
  if (pIdx !== room.currentTurn) return;
  const p = room.players[pIdx];
  if (!p || p.folded || p.allIn) return;

  clearTimeout(p.disconnectTimer);
  const toCall = room.currentBet - p.bet;

  if (action === 'fold') {
    p.folded = true;
    p.actedThisRound = true;
    p.lastAction = '✕ 弃牌';
    addLog(room, `${p.name} 弃牌`);
    room.lastEvent = { id: Date.now() + Math.random(), type: 'fold', playerId: p.id };
  } else if (action === 'check') {
    if (toCall > 0) return;
    p.actedThisRound = true;
    p.lastAction = '✓ 过牌';
    addLog(room, `${p.name} 过牌`);
    room.lastEvent = { id: Date.now() + Math.random(), type: 'check', playerId: p.id };
  } else if (action === 'call') {
    if (toCall <= 0) return;
    p.totalContributed += toCall;
    p.bet += toCall;
    room.pot += toCall;
    p.actedThisRound = true;
    if (room.allInActive) {
      p.allIn = true;
      p.lastAction = `跟满 All-In (${p.bet})`;
      addLog(room, `${p.name} 跟注 All-In 补齐 ${toCall}`, true);
    } else {
      p.lastAction = `跟注 ${p.bet}`;
      addLog(room, `${p.name} 跟注 ${toCall} (本轮共 ${p.bet})`);
    }
    room.lastEvent = { id: Date.now() + Math.random(), type: 'chip', playerId: p.id, count: Math.min(4, Math.ceil(toCall / 3)) };
  } else if (action === 'bet') {
    if (room.allInActive) return;
    const val = Number(betVal);
    if (!Number.isInteger(val) || val <= room.currentBet || val > 6) return;
    const added = val - p.bet;
    p.totalContributed += added;
    p.bet = val;
    room.pot += added;
    p.actedThisRound = true;
    const isOpening = room.currentBet === 0;
    room.currentBet = val;
    for (const other of room.players) {
      if (other.id !== p.id && !other.folded && !other.allIn) other.actedThisRound = false;
    }
    p.lastAction = isOpening ? `下注 ${val}` : `加注到 ${val}`;
    addLog(room, `${p.name} ${p.lastAction}`);
    room.lastEvent = { id: Date.now() + Math.random(), type: 'chip', playerId: p.id, count: Math.min(4, Math.ceil(added / 2)) };
  } else if (action === 'allin') {
    const cap = ALLIN_CAP[room.stage];
    if (!cap || room.allInActive) return;
    const added = cap - p.bet;
    p.totalContributed += added;
    p.bet = cap;
    room.pot += added;
    p.allIn = true;
    p.actedThisRound = true;
    room.allInActive = true;
    room.currentBet = cap;
    for (const other of room.players) {
      if (other.id !== p.id && !other.folded && !other.allIn) other.actedThisRound = false;
    }
    p.lastAction = `All-In ${cap}`;
    addLog(room, `${p.name} 选择 All-In 下满 ${cap}！`, true);
    room.lastEvent = { id: Date.now() + Math.random(), type: 'allin', playerId: p.id, cap, count: 5 };
  } else {
    return;
  }

  advanceAfterAction(room);
}

function advanceAfterAction(room) {
  const inHand = room.players.filter(p => !p.folded);
  if (inHand.length === 0) {
    room.stage = 'lobby';
    room.currentTurn = -1;
    broadcastRoom(room);
    return;
  }
  if (inHand.length === 1) {
    const winner = inHand[0];
    settleHandLedger(room, new Map([[winner.id, room.pot]]));
    const net = room.pot - winner.totalContributed;
    winner.lastAction = `赢 +${room.pot} (净+${net})`;
    room.winnerIds = [winner.id];
    room.stage = 'showdown';
    room.currentTurn = -1;
    room.statusMsg = `本局结束：${winner.name} 赢得底池 ${room.pot}！`;
    addLog(room, `${winner.name} 赢得底池 ${room.pot}（其余玩家弃牌）`, true);
    broadcastRoom(room);
    return;
  }

  const needAction = inHand.filter(p => !p.allIn && (!p.actedThisRound || p.bet < room.currentBet));
  if (needAction.length === 0) {
    if (room.allInActive) {
      if (room.community.length < 5) {
        room.stage = 'choose_runs';
        room.currentTurn = -1;
        room.votes = new Map();
        room.statusMsg = `全押已成局！请所有未弃牌玩家投票选择跑码轮数（0/${inHand.length}）`;
        broadcastRoom(room);
      } else {
        room.boards = [room.community];
        resolveShowdown(room);
      }
      return;
    }
    advanceStage(room);
    return;
  }

  room.currentTurn = nextEligibleIdx(
    room,
    room.currentTurn,
    p => !p.folded && !p.allIn && (!p.actedThisRound || p.bet < room.currentBet)
  );
  room.statusMsg = `轮到 ${room.players[room.currentTurn].name} 行动`;
  broadcastRoom(room);
}

function advanceStage(room) {
  for (const p of room.players) {
    p.bet = 0;
    p.actedThisRound = false;
    if (!p.folded) p.lastAction = '';
  }
  room.currentBet = 0;
  room.newlyDealtIds = [];

  if (room.stage === 'preflop') {
    room.stage = 'flop';
    for (let i = 0; i < 3; i++) {
      const c = room.deck.pop();
      room.community.push(c);
      room.newlyDealtIds.push(c.id);
    }
    addLog(room, `翻牌: ${room.community.map(c => RANK_LABELS[c.rank] + SUIT_SYM[c.suit]).join(' ')}`);
  } else if (room.stage === 'flop') {
    room.stage = 'turn';
    const c = room.deck.pop();
    room.community.push(c);
    room.newlyDealtIds.push(c.id);
    addLog(room, `转牌: ${RANK_LABELS[c.rank] + SUIT_SYM[c.suit]}`);
  } else if (room.stage === 'turn') {
    room.stage = 'river';
    const c = room.deck.pop();
    room.community.push(c);
    room.newlyDealtIds.push(c.id);
    addLog(room, `河牌: ${RANK_LABELS[c.rank] + SUIT_SYM[c.suit]}`);
  } else if (room.stage === 'river') {
    room.boards = [room.community];
    resolveShowdown(room);
    return;
  }

  room.currentTurn = nextEligibleIdx(room, room.dealerIdx, p => !p.folded && !p.allIn);
  room.statusMsg = `轮到 ${room.players[room.currentTurn].name} 行动`;
  room.lastEvent = { id: Date.now() + Math.random(), type: 'deal' };
  broadcastRoom(room);
}

function finalizeVotesIfReady(room) {
  if (room.stage !== 'choose_runs') return;
  const voters = room.players.filter(p => !p.folded);
  if (voters.length === 0) return;
  const votedCount = voters.filter(p => room.votes.has(p.id)).length;

  if (votedCount < voters.length) {
    room.statusMsg = `全押跑码投票中（${votedCount}/${voters.length}），平票时由当前牌力最大者决定`;
    broadcastRoom(room);
    return;
  }

  const tally = { 1: 0, 2: 0, 3: 0 };
  const voteDetails = [];
  for (const p of voters) {
    const c = room.votes.get(p.id);
    tally[c]++;
    voteDetails.push(`${p.name}:${c}轮`);
  }
  addLog(room, `跑码投票：${voteDetails.join('，')}`);

  const maxCount = Math.max(tally[1], tally[2], tally[3]);
  const tied = [1, 2, 3].filter(x => tally[x] === maxCount);
  let finalRuns = tied[0];
  let reason = `得票最多 (${maxCount}票)`;

  if (tied.length > 1) {
    let strongest = voters[0];
    let bestScore = -1;
    for (const p of voters) {
      const sc = getCurrentHandScore(room, p);
      if (sc > bestScore) { bestScore = sc; strongest = p; }
    }
    finalRuns = room.votes.get(strongest.id);
    reason = `平票，当前牌力最大者【${strongest.name}】决定`;
  }

  addLog(room, `最终跑码 ${finalRuns} 轮（${reason}）`, true);
  executeRunouts(room, finalRuns);
}

function castVote(room, playerId, runs) {
  if (room.stage !== 'choose_runs') return;
  const r = Number(runs);
  if (![1, 2, 3].includes(r)) return;
  const voters = room.players.filter(p => !p.folded);
  if (!voters.some(p => p.id === playerId)) return;

  room.votes.set(playerId, r);
  finalizeVotesIfReady(room);
}

function evaluateSingleBoard(room, board, boardPot, inHand) {
  let bestScore = -1;
  let winners = [];
  const evals = new Map();
  for (const p of inHand) {
    const ev = evaluateBestHand([...p.cards, ...board]);
    evals.set(p.id, ev);
    if (ev.score > bestScore) { bestScore = ev.score; winners = [p.id]; }
    else if (ev.score === bestScore) winners.push(p.id);
  }
  const eachWin = Math.floor(boardPot / winners.length);
  let odd = boardPot - eachWin * winners.length;
  const ordered = [...winners].sort((a, b) => {
    const iA = room.players.findIndex(p => p.id === a);
    const iB = room.players.findIndex(p => p.id === b);
    const dA = (iA - room.dealerIdx - 1 + room.players.length) % room.players.length;
    const dB = (iB - room.dealerIdx - 1 + room.players.length) % room.players.length;
    return dA - dB;
  });
  const payouts = new Map();
  for (const wId of ordered) {
    const extra = odd > 0 ? 1 : 0;
    if (odd > 0) odd--;
    payouts.set(wId, eachWin + extra);
  }
  return { ordered, evals, payouts };
}

function executeRunouts(room, numRuns) {
  room.boards = [];
  room.boardWinners = [];
  room.revealedBoardsCount = 0;
  const needed = 5 - room.community.length;
  for (let r = 0; r < numRuns; r++) {
    const b = [...room.community];
    for (let k = 0; k < needed; k++) b.push(room.deck.pop());
    room.boards.push(b);
  }

  if (numRuns === 1) {
    room.revealedBoardsCount = 1;
    room.newlyDealtIds = room.boards[0].slice(room.community.length).map(c => c.id);
    resolveShowdown(room);
    return;
  }

  room.stage = 'running_out';
  room.currentTurn = -1;
  const inHand = room.players.filter(p => !p.folded);
  const basePotShare = Math.floor(room.pot / numRuns);
  let potRem = room.pot - basePotShare * numRuns;
  const boardPots = room.boards.map(() => {
    const bp = basePotShare + (potRem > 0 ? 1 : 0);
    if (potRem > 0) potRem--;
    return bp;
  });

  function revealNext(idx) {
    room.revealedBoardsCount = idx + 1;
    const board = room.boards[idx];
    room.newlyDealtIds = board.slice(room.community.length).map(c => c.id);
    const { ordered, evals, payouts } = evaluateSingleBoard(room, board, boardPots[idx], inHand);
    const winTxt = ordered.map(id => {
      const wp = room.players.find(p => p.id === id);
      return `${wp.name} (${describeHand(evals.get(id))}) +${payouts.get(id)}`;
    }).join(' / ');
    room.boardWinners[idx] = `🏆 ${winTxt}`;
    room.statusMsg = `正在开第 ${idx + 1}/${numRuns} 轮：${winTxt}`;
    room.lastEvent = { id: Date.now() + Math.random(), type: 'deal' };
    broadcastRoom(room);

    if (idx + 1 < numRuns) {
      room.runoutTimer = setTimeout(() => revealNext(idx + 1), 2100);
    } else {
      room.runoutTimer = setTimeout(() => resolveShowdown(room), 1100);
    }
  }
  revealNext(0);
}

function resolveShowdown(room) {
  room.stage = 'showdown';
  room.currentTurn = -1;
  const inHand = room.players.filter(p => !p.folded);
  const boards = room.boards.length ? room.boards : [room.community];
  const numBoards = boards.length;
  room.revealedBoardsCount = numBoards;

  const basePotShare = Math.floor(room.pot / numBoards);
  let potRemainder = room.pot - basePotShare * numBoards;

  const winSet = new Set();
  const winCards = new Set();
  const summaryParts = [];
  const winTotals = new Map();

  boards.forEach((board, bIdx) => {
    const boardPot = basePotShare + (potRemainder > 0 ? 1 : 0);
    if (potRemainder > 0) potRemainder--;

    const { ordered, evals, payouts } = evaluateSingleBoard(room, board, boardPot, inHand);
    for (const [wId, amt] of payouts.entries()) {
      winTotals.set(wId, (winTotals.get(wId) || 0) + amt);
      winSet.add(wId);
      for (const c of evals.get(wId).cards) winCards.add(c.id);
    }

    const winTxt = ordered.map(id => {
      const wp = room.players.find(p => p.id === id);
      return `${wp.name} (${describeHand(evals.get(id))}) +${payouts.get(id)}`;
    }).join(' / ');
    room.boardWinners[bIdx] = `🏆 ${winTxt}`;
    const prefix = numBoards > 1 ? `第${bIdx + 1}轮(${boardPot})` : `底池(${boardPot})`;
    summaryParts.push(`${prefix}: ${winTxt}`);
    addLog(room, `摊牌 ${prefix}: ${winTxt}`, true);
  });

  settleHandLedger(room, winTotals);
  for (const [wId, totalWon] of winTotals.entries()) {
    const wp = room.players.find(p => p.id === wId);
    const net = Number((totalWon - wp.totalContributed).toFixed(2));
    wp.lastAction = `赢 ${totalWon} (${net >= 0 ? '+' : ''}${net})`;
  }

  room.winnerIds = [...winSet];
  room.winningCardIds = [...winCards];
  room.statusMsg = `结算：${summaryParts.join(' ｜ ')}`;
  room.lastEvent = { id: Date.now() + Math.random(), type: 'win' };
  broadcastRoom(room);
}

function kickPlayer(room, targetId) {
  const idx = room.players.findIndex(p => p.id === targetId);
  if (idx === -1 || targetId === room.hostId) return;

  const target = room.players[idx];
  clearTimeout(target.disconnectTimer);
  const wasTurn = idx === room.currentTurn;

  if (target.ws && target.ws.readyState === 1) {
    target.ws.send(JSON.stringify({ type: 'kicked', message: '你已被房主移出房间' }));
    target.ws.close();
  }

  room.players.splice(idx, 1);
  room.votes.delete(targetId);

  if (room.players.length === 0) return;

  if (idx < room.dealerIdx) room.dealerIdx--;
  if (room.dealerIdx >= room.players.length) room.dealerIdx = 0;

  if (idx < room.currentTurn) {
    room.currentTurn--;
  } else if (wasTurn) {
    room.currentTurn = (idx - 1 + room.players.length) % room.players.length;
  }

  addLog(room, `${target.name} 已被房主移出房间`, true);

  if (['preflop', 'flop', 'turn', 'river'].includes(room.stage)) {
    const inHand = room.players.filter(p => !p.folded);
    if (inHand.length <= 1 || wasTurn) {
      advanceAfterAction(room);
      return;
    }
  } else if (room.stage === 'choose_runs') {
    finalizeVotesIfReady(room);
    return;
  }

  broadcastRoom(room);
}

function disbandRoom(room) {
  clearTimeout(room.runoutTimer);
  for (const p of room.players) {
    clearTimeout(p.disconnectTimer);
    if (p.ws && p.ws.readyState === 1) {
      p.ws.send(JSON.stringify({ type: 'room_disbanded', message: '房主已解散房间，所有识别码已失效' }));
      p.ws.close();
    }
  }
  rooms.delete(room.code);
}

// ================== State Serialization ==================
function buildClientState(room, viewerId) {
  const showAll = (room.stage === 'showdown' || room.stage === 'running_out') &&
    room.players.filter(p => !p.folded).length > 1;
  const viewer = room.players.find(p => p.id === viewerId);
  let myBestHand = '';
  if (viewer && viewer.cards.length === 2 && !viewer.folded) {
    const board = room.boards.length ? room.boards[0] : room.community;
    const ev = evaluateBestHand([...viewer.cards, ...board]);
    myBestHand = board.length >= 3 ? describeHand(ev) : ev.name;
  }

  const voters = room.players.filter(p => !p.folded);
  return {
    type: 'state_update',
    roomCode: room.code,
    hostId: room.hostId,
    myId: viewerId,
    stage: room.stage,
    handNumber: room.handNumber,
    dealerIdx: room.dealerIdx,
    currentTurn: room.currentTurn,
    currentBet: room.currentBet,
    allInActive: room.allInActive,
    pot: room.pot,
    community: room.community,
    boards: room.boards,
    boardWinners: room.boardWinners,
    revealedBoardsCount: room.revealedBoardsCount,
    newlyDealtIds: room.newlyDealtIds,
    winningCardIds: room.winningCardIds,
    winnerIds: room.winnerIds,
    statusMsg: room.statusMsg,
    myBestHand,
    myVoted: room.votes.has(viewerId),
    voteProgress: `${voters.filter(p => room.votes.has(p.id)).length}/${voters.length}`,
    hasHalvedBill: room.hasHalvedBill,
    logs: room.logs.slice(0, 50),
    lastEvent: room.lastEvent,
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
      cards: (p.id === viewerId || (showAll && !p.folded)) ? p.cards : p.cards.map(() => null)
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

// ================== HTTP + WebSocket ==================
const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];
  if (urlPath === '/' || urlPath === '/index.html') {
    const filePath = path.join(__dirname, 'public', 'index.html');
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(500); res.end('Internal Error'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

const wss = new WebSocketServer({ server });

// WebSocket heartbeat to keep mobile & cloud proxy connections alive
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 20000);

wss.on('close', () => clearInterval(heartbeatInterval));

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let boundRoom = null;
  let boundPlayer = null;

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }

    if (msg.type === 'create_room') {
      if (String(msg.adminPassword || '') !== ADMIN_PASSWORD) {
        ws.send(JSON.stringify({ type: 'error', message: '管理员密码错误，无法创建房间' }));
        return;
      }
      const pin = String(msg.pin || '').trim();
      if (!/^\d{4}$/.test(pin)) {
        ws.send(JSON.stringify({ type: 'error', message: '请输入 4 位数字识别码' }));
        return;
      }
      const name = String(msg.name || '房主').trim().slice(0, 14) || '房主';
      const room = createRoom();
      const player = {
        id: crypto.randomUUID(),
        pin,
        name,
        chips: 0,
        chipsBackup: 0,
        cards: [],
        bet: 0,
        totalContributed: 0,
        folded: false,
        allIn: false,
        sittingOut: false,
        actedThisRound: false,
        connected: true,
        disconnectTimer: null,
        lastAction: '',
        ws
      };
      room.players.push(player);
      room.hostId = player.id;
      boundRoom = room;
      boundPlayer = player;
      ws.send(JSON.stringify({ type: 'joined', roomCode: room.code, playerId: player.id, pin: player.pin }));
      broadcastRoom(room);
    }

    else if (msg.type === 'join_room') {
      const code = String(msg.roomCode || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        ws.send(JSON.stringify({ type: 'error', message: `未找到房间 ${code}（或房间已解散）` }));
        return;
      }

      const pin = String(msg.pin || '').trim();
      if (!/^\d{4}$/.test(pin)) {
        ws.send(JSON.stringify({ type: 'error', message: '请输入 4 位数字识别码' }));
        return;
      }

      const name = String(msg.name || '').trim().slice(0, 14);

      // Rejoin by 4-digit PIN inside this room
      const existing = room.players.find(p => p.pin === pin);
      if (existing) {
        clearTimeout(existing.disconnectTimer);
        if (existing.ws && existing.ws !== ws && existing.ws.readyState === 1) {
          existing.ws.close();
        }
        existing.ws = ws;
        existing.connected = true;
        if (name) existing.name = name;
        boundRoom = room;
        boundPlayer = existing;
        addLog(room, `${existing.name} 使用识别码重新回到房间`);
        ws.send(JSON.stringify({ type: 'joined', roomCode: room.code, playerId: existing.id, pin: existing.pin }));
        broadcastRoom(room);
        return;
      }

      if (room.players.length >= 8) {
        ws.send(JSON.stringify({ type: 'error', message: '房间已满（最多 8 人）' }));
        return;
      }

      const finalName = name || `玩家${room.players.length + 1}`;
      const inGame = !['lobby', 'showdown'].includes(room.stage);
      const player = {
        id: crypto.randomUUID(),
        pin,
        name: finalName,
        chips: 0,
        chipsBackup: 0,
        cards: [],
        bet: 0,
        totalContributed: 0,
        folded: inGame,
        allIn: false,
        sittingOut: inGame,
        actedThisRound: false,
        connected: true,
        disconnectTimer: null,
        lastAction: inGame ? '等待下局' : '',
        ws
      };
      room.players.push(player);
      boundRoom = room;
      boundPlayer = player;
      addLog(room, `${player.name} 加入了房间`);
      ws.send(JSON.stringify({ type: 'joined', roomCode: room.code, playerId: player.id, pin: player.pin }));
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
      applyAction(boundRoom, boundPlayer.id, msg.action, msg.betVal);
    }

    else if (msg.type === 'vote_runs') {
      if (!boundRoom || !boundPlayer) return;
      castVote(boundRoom, boundPlayer.id, msg.runs);
    }

    else if (msg.type === 'kick_player') {
      if (!boundRoom || !boundPlayer || boundRoom.hostId !== boundPlayer.id) return;
      kickPlayer(boundRoom, msg.targetId);
    }

    else if (msg.type === 'settle_half') {
      if (!boundRoom || !boundPlayer || boundRoom.hostId !== boundPlayer.id) return;
      if (boundRoom.hasHalvedBill) return;
      for (const p of boundRoom.players) {
        p.chipsBackup = p.chips;
        p.chips = Number((p.chips / 2).toFixed(2));
      }
      boundRoom.hasHalvedBill = true;
      addLog(boundRoom, '房主执行了「账单除以 2」', true);
      broadcastRoom(boundRoom);
    }

    else if (msg.type === 'restore_bill') {
      if (!boundRoom || !boundPlayer || boundRoom.hostId !== boundPlayer.id) return;
      if (!boundRoom.hasHalvedBill) return;
      for (const p of boundRoom.players) {
        if (typeof p.chipsBackup === 'number') p.chips = p.chipsBackup;
      }
      boundRoom.hasHalvedBill = false;
      addLog(boundRoom, '房主恢复了原账单', true);
      broadcastRoom(boundRoom);
    }

    else if (msg.type === 'reset_all_zero') {
      if (!boundRoom || !boundPlayer || boundRoom.hostId !== boundPlayer.id) return;
      clearTimeout(boundRoom.runoutTimer);
      for (const p of boundRoom.players) {
        p.chips = 0;
        p.chipsBackup = 0;
      }
      boundRoom.hasHalvedBill = false;
      boundRoom.handNumber = 0;
      boundRoom.logs = [];
      addLog(boundRoom, '房主已清零重新开局', true);
      startNewHand(boundRoom);
    }

    else if (msg.type === 'disband_room') {
      if (!boundRoom || !boundPlayer || boundRoom.hostId !== boundPlayer.id) return;
      disbandRoom(boundRoom);
    }
  });

  ws.on('close', () => {
    if (!boundRoom || !boundPlayer) return;
    if (boundPlayer.ws !== ws) return; // Already replaced by a newer reconnected socket
    if (!boundRoom.players.some(p => p.id === boundPlayer.id)) return;
    boundPlayer.connected = false;
    boundPlayer.ws = null;
    addLog(boundRoom, `${boundPlayer.name} 暂时断线（可通过识别码重连）`);

    // 30s grace period before auto-folding if it's their turn
    const idx = boundRoom.players.findIndex(p => p.id === boundPlayer.id);
    if (!['lobby', 'showdown', 'choose_runs', 'running_out'].includes(boundRoom.stage) && idx === boundRoom.currentTurn) {
      boundPlayer.disconnectTimer = setTimeout(() => {
        if (boundPlayer && !boundPlayer.connected && boundRoom.players.some(p => p.id === boundPlayer.id)) {
          applyAction(boundRoom, boundPlayer.id, 'fold');
        }
      }, 30000);
    }
    broadcastRoom(boundRoom);
  });
});

server.listen(PORT, () => {
  console.log(`Tianshen Texas Hold'em server running on port ${PORT}`);
});
