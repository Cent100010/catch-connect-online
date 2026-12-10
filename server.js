'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const SUITS = ['♠️', '♣️', '❤️', '♦️'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8'];
const RANK_NUM = { A: 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8 };
const RED_SUITS = new Set(['❤️', '♦️']);
const BLACK_SUITS = new Set(['♠️', '♣️']);

const rooms = new Map();
const socketToRoom = new Map();

const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.get(['/', '/index.html'], (req, res) => {
  const publicIndex = path.join(__dirname, 'public', 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');
  const target = fs.existsSync(publicIndex) ? publicIndex : rootIndex;
  res.sendFile(target);
});

// ======================== カード・ペア・役判定 ========================

function makeDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ suit, rank });
      deck.push({ suit, rank });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function isPair(c1, c2) {
  if (!c1 || !c2 || c1.suit !== c2.suit) return false;
  const r1 = RANK_NUM[c1.rank];
  const r2 = RANK_NUM[c2.rank];
  return r1 === r2 || Math.abs(r1 - r2) === 1 || (r1 === 1 && r2 === 8) || (r1 === 8 && r2 === 1);
}

function isSameMatch(pair) {
  return pair[0].suit === pair[1].suit && pair[0].rank === pair[1].rank;
}

function is18Pair(pair) {
  const r1 = RANK_NUM[pair[0].rank];
  const r2 = RANK_NUM[pair[1].rank];
  return (r1 === 1 && r2 === 8) || (r1 === 8 && r2 === 1);
}

function evaluateYaku(pairs4, isCatch = false) {
  const cards = pairs4.flat();
  const suits = new Set(cards.map(c => c.suit));
  const ranks = new Set(cards.map(c => c.rank));
  const yakuList = [];
  let totalScore = 0;

  if (ranks.size === 1) {
    yakuList.push('ワンナンバー');
    totalScore += 100;
  } else if (ranks.size === 2) {
    yakuList.push('ツーナンバー');
    totalScore += 4;
  } else if (ranks.size === 3) {
    yakuList.push('スリーナンバー');
    totalScore += 2;
  } else if (ranks.size === 4) {
    yakuList.push('フォーナンバー');
    totalScore += 1;
  }

  if (ranks.size === 8) {
    yakuList.push('ストレート');
    totalScore += 4;
  }

  if (suits.size === 1) {
    yakuList.push('フラッシュ');
    totalScore += 4;
  } else if ([...suits].every(s => BLACK_SUITS.has(s))) {
    yakuList.push('ブラックマーク');
    totalScore += 2;
  } else if ([...suits].every(s => RED_SUITS.has(s))) {
    yakuList.push('レッドマーク');
    totalScore += 2;
  } else if (suits.size === 4) {
    yakuList.push('フォーマーク');
    totalScore += 1;
  }

  const matches = pairs4.filter(isSameMatch).length;
  if (matches === 4) {
    yakuList.push('フォーマッチ');
    totalScore += 4;
  } else if (matches === 3) {
    yakuList.push('スリーマッチ');
    totalScore += 2;
  } else if (matches === 2) {
    yakuList.push('ツーマッチ');
    totalScore += 1;
  } else if (matches === 1 && isCatch) {
    yakuList.push('ワンマッチ');
    totalScore += 1;
  }

  if (isCatch) {
    const count18 = pairs4.filter(is18Pair).length;
    if (count18 === 1) {
      yakuList.push('ワンワンエイト');
      totalScore += 1;
    }
  }

  return { yakuList, totalScore };
}

function findOpenCandidates(hand) {
  const res = [];
  for (let i = 0; i < hand.length; i++) {
    for (let j = i + 1; j < hand.length; j++) {
      if (isPair(hand[i], hand[j])) {
        res.push({ i, j, card1: hand[i], card2: hand[j] });
      }
    }
  }
  return res;
}

function getCatchCandidates(room, playerIdx) {
  const p = room.players[playerIdx];
  if (p.goldCoins > 0 || p.openPairs.length !== 3) return [];
  const res = [];
  let idCounter = 0;
  for (let oppIdx = 0; oppIdx < 4; oppIdx++) {
    if (oppIdx === playerIdx) continue;
    const opp = room.players[oppIdx];
    if (opp.discardPile.length === 0) continue;
    const topCard = opp.discardPile[opp.discardPile.length - 1];
    for (let hIdx = 0; hIdx < p.hand.length; hIdx++) {
      if (isPair(topCard, p.hand[hIdx])) {
        const pairs4 = [...p.openPairs, [topCard, p.hand[hIdx]]];
        const { yakuList, totalScore } = evaluateYaku(pairs4, true);
        if (totalScore >= 1) {
          res.push({
            id: `catch_${idCounter++}`,
            targetId: oppIdx,
            targetName: opp.name,
            targetCard: topCard,
            handIndex: hIdx,
            pairs4,
            yakuList,
            totalScore,
            damage: totalScore * 3
          });
        }
      }
    }
  }
  return res;
}

function getConnectCandidates(room, playerIdx) {
  const p = room.players[playerIdx];
  const reqOpen = p.goldCoins > 0 ? 4 : 3;
  if (p.openPairs.length < reqOpen) return [];
  const mult = p.silverCoins > 0 ? 3 : 1; // 調整案: 銀コインはコネクト3倍

  if (p.goldCoins > 0) {
    // 金コイン所持時は場に4組オープンでコネクト可能
    const pairs4 = p.openPairs.slice(0, 4);
    const { yakuList, totalScore } = evaluateYaku(pairs4, false);
    if (totalScore < 1) return [];
    return [{
      id: 'connect_gold',
      i: 0,
      j: 0,
      isGoldFourOpen: true,
      pairs4,
      yakuList,
      totalScore,
      multiplier: mult,
      damage: totalScore * mult
    }];
  }

  const cands = findOpenCandidates(p.hand);
  const res = [];
  let idCounter = 0;
  for (const c of cands) {
    const pairs4 = [...p.openPairs, [c.card1, c.card2]];
    const { yakuList, totalScore } = evaluateYaku(pairs4, false);
    if (totalScore >= 1) {
      res.push({
        id: `conn_${idCounter++}`,
        i: c.i,
        j: c.j,
        isGoldFourOpen: false,
        pairs4,
        yakuList,
        totalScore,
        multiplier: mult,
        damage: totalScore * mult
      });
    }
  }
  return res;
}

// ======================== 期待順位ポイント最大化の最良CPU AI ========================

const RANK_POINTS = [3, 1, -1, -3];

function computeExactRankPoints(scores, winnerId = -1) {
  if (winnerId >= 0) {
    const indexed = [0, 1, 2, 3].sort((a, b) => {
      if (scores[b] !== scores[a]) return scores[b] - scores[a];
      if (a === winnerId) return -1;
      if (b === winnerId) return 1;
      return b - a;
    });
    const pts = [0, 0, 0, 0];
    indexed.forEach((pIdx, rankIdx) => { pts[pIdx] = RANK_POINTS[rankIdx]; });
    return pts;
  }
  const indexed = [0, 1, 2, 3].sort((a, b) => scores[b] - scores[a]);
  const pts = [0, 0, 0, 0];
  let i = 0;
  while (i < 4) {
    let j = i;
    while (j < 4 && scores[indexed[j]] === scores[indexed[i]]) j++;
    let sum = 0;
    for (let k = i; k < j; k++) sum += RANK_POINTS[k];
    const avg = sum / (j - i);
    for (let k = i; k < j; k++) pts[indexed[k]] = avg;
    i = j;
  }
  return pts;
}

/**
 * 1位+3 / 2位+1 / 3位-1 / 4位-3 を想定した期待順位ポイント効用関数
 */
function evalStandingsUtility(scores, myId, winnerId = -1) {
  const minScore = Math.min(...scores);
  if (minScore <= 0) {
    return computeExactRankPoints(scores, winnerId)[myId];
  }
  const exactPts = computeExactRankPoints(scores)[myId];
  const myScore = scores[myId];
  const others = scores.filter((_, i) => i !== myId);
  const maxOther = Math.max(...others);
  const sorted = [...scores].sort((a, b) => b - a);

  // 現在順位ポイントをベースに、今後の逆転・防衛余力（点差と0点までの余裕）を連続値で評価
  let utility = exactPts * 0.72;
  // 他者との相対点差による順位維持/逆転期待
  for (const os of others) {
    const diff = myScore - os;
    utility += Math.tanh(diff / 5.5) * 0.42;
  }
  // 0点終了ラインへの近さ（自分が0点付近だと4位確定リスク急増）
  if (myScore <= 4) {
    utility -= (5 - myScore) * 0.22;
  }
  // 1位との差が小さく、次で逆転できる位置ならボーナス
  if (myScore < maxOther && maxOther - myScore <= 3) {
    utility += 0.18;
  }
  // 自分がトップかつ3位以下が0点付近なら早期決着有利
  if (myScore >= sorted[0] && sorted[3] <= 4) {
    utility += 0.25;
  }
  return utility;
}

function cardKey(c) {
  return `${c.suit}_${c.rank}`;
}

/**
 * 見えているカードから山札・未公開手札に何枚残っているかをカウントする
 */
function buildUnseenCounts(room, observerIdx) {
  const counts = {};
  for (const s of SUITS) {
    for (const r of RANKS) {
      counts[`${s}_${r}`] = 2;
    }
  }
  const dec = c => {
    const k = cardKey(c);
    if (counts[k] > 0) counts[k]--;
  };
  room.players.forEach((p, idx) => {
    for (const pair of p.openPairs) {
      dec(pair[0]);
      dec(pair[1]);
    }
    for (const c of p.discardPile) dec(c);
    if (idx === observerIdx) {
      for (const c of p.hand) dec(c);
    }
  });
  return counts;
}

/**
 * 既存の公開ペア群に対して、新規ペア(または4組目候補)を加えたときの期待役点評価
 */
function scorePartialPairs(pairs) {
  if (pairs.length === 0) return 0;
  const cards = pairs.flat();
  const suits = new Set(cards.map(c => c.suit));
  const ranks = new Set(cards.map(c => c.rank));
  const matches = pairs.filter(isSameMatch).length;

  const count18 = pairs.filter(is18Pair).length;
  let s = matches * 1.4 + (count18 === 1 ? 0.85 : (count18 >= 2 ? -0.4 : 0));
  if (suits.size === 1) s += 3.2 * (pairs.length / 4);
  else if ([...suits].every(su => BLACK_SUITS.has(su)) || [...suits].every(su => RED_SUITS.has(su))) {
    s += 1.6 * (pairs.length / 4);
  } else if (suits.size === 4 && pairs.length >= 3) {
    s += 0.7;
  }
  if (ranks.size <= 2) s += 2.8;
  else if (ranks.size === 3) s += 1.3;
  else if (ranks.size === 4 && pairs.length >= 3) s += 0.5;
  if (ranks.size === cards.length && cards.length >= 6) s += 1.2; // ストレート気配

  if (pairs.length === 4) {
    const { totalScore } = evaluateYaku(pairs, false);
    return totalScore >= 1 ? totalScore * 2.5 : -10;
  }
  return s;
}

/**
 * カード1枚を手札に残す価値（他カードとのペア候補・山札の相方残存数）
 */
function cardKeepValue(card, hand, openPairs, unseenCounts) {
  let v = 0;
  for (const h of hand) {
    if (h !== card && isPair(card, h)) v += 4.5;
  }
  // 未知領域の相方枚数
  const r = RANK_NUM[card.rank];
  const adj = [
    r,
    r === 1 ? 8 : r - 1,
    r === 8 ? 1 : r + 1
  ];
  for (const nr of new Set(adj)) {
    const rStr = nr === 1 ? 'A' : String(nr);
    v += (unseenCounts[`${card.suit}_${rStr}`] || 0) * 0.9;
  }
  // 公開ペアとの役シナジー
  if (openPairs.length > 0) {
    const openCards = openPairs.flat();
    if (openCards.some(c => c.suit === card.suit)) v += 0.8;
    if (openCards.some(c => c.rank === card.rank)) v += 0.9;
  }
  return v;
}

/**
 * 捨て札として出したときの「他家のキャッチ放銃危険度」を計算
 */
function discardDangerPenalty(room, cpuIdx, card) {
  const scores = room.players.map(p => p.score);
  const curU = evalStandingsUtility(scores, cpuIdx);
  let penalty = 0;
  for (let o = 0; o < 4; o++) {
    if (o === cpuIdx) continue;
    const opp = room.players[o];
    if (opp.goldCoins > 0 || opp.openPairs.length !== 3) continue;
    // 相手が3組オープンしてキャッチ待ち状態
    let estScore = 1;
    const testPairs = [...opp.openPairs, [card, card]];
    const { totalScore } = evaluateYaku(testPairs, true);
    estScore = Math.max(1, totalScore);
    const dmg = estScore * 3;
    const afterScores = [...scores];
    afterScores[cpuIdx] -= dmg;
    for (let k = 0; k < 4; k++) {
      if (k !== o && room.players[k].brownCoins > 0) {
        afterScores[k] -= room.players[k].brownCoins * 2;
      }
    }
    const lossU = curU - evalStandingsUtility(afterScores, cpuIdx);
    // 相手の手札枚数が多いほど相方を持っている確率が高い
    const hitProb = Math.min(0.65, opp.hand.length * 0.13);
    penalty += Math.max(0, lossU) * hitProb * 2.2;
  }
  return penalty;
}

function chooseBestDiscardIndex(room, cpuIdx) {
  const p = room.players[cpuIdx];
  const unseen = buildUnseenCounts(room, cpuIdx);
  let bestIdx = 0;
  let bestCost = Infinity;
  for (let i = 0; i < p.hand.length; i++) {
    const c = p.hand[i];
    const rest = p.hand.filter((_, idx) => idx !== i);
    const keepVal = cardKeepValue(c, rest, p.openPairs, unseen);
    const danger = discardDangerPenalty(room, cpuIdx, c);
    const cost = keepVal + danger * 3.0;
    if (cost < bestCost) {
      bestCost = cost;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function chooseDropGiveIndices(room, targetIdx, attackerIdx) {
  const target = room.players[targetIdx];
  const attacker = room.players[attackerIdx];
  const pile = target.discardPile;
  const takeCount = Math.min(2, pile.length);
  if (takeCount <= 0) return [];

  const unseen = buildUnseenCounts(room, targetIdx);
  const scored = pile.map((c, idx) => {
    let val = 0;
    // 相手の公開ペアとの役シナジー・スート一致・数字一致が低いほど相手に渡しやすい
    for (const pair of attacker.openPairs) {
      if (isPair(c, pair[0]) || isPair(c, pair[1])) val += 1.6;
      if (c.suit === pair[0].suit) val += 1.1;
      if (c.rank === pair[0].rank || c.rank === pair[1].rank) val += 1.0;
    }
    // 同じスートや隣り合う数字の未見カードが多いほど相手の手札でペアになりやすい
    const suitBase = cardKey(c);
    val += (unseen[suitBase] || 0) * 0.45;
    for (const r of RANKS) {
      if (r !== c.rank && isPair(c, { suit: c.suit, rank: r })) {
        val += (unseen[`${c.suit}_${r}`] || 0) * 0.30;
      }
    }
    // 自分の最新捨て札（一番右）はキャッチ振り込みリスクを消すためわずかに優先して渡す
    if (idx === pile.length - 1) val -= 0.15;
    return { idx, val };
  });

  scored.sort((a, b) => a.val - b.val);
  return scored.slice(0, takeCount).map(x => x.idx).sort((a, b) => a - b);
}

function chooseBestWinCandidate(room, cpuIdx, candidates, isCatch) {
  if (candidates.length === 0) return null;
  const scores = room.players.map(p => p.score);
  const curU = evalStandingsUtility(scores, cpuIdx);

  let best = null;
  let bestU = -Infinity;
  for (const cand of candidates) {
    const nextScores = [...scores];
    if (isCatch) {
      nextScores[cand.targetId] -= cand.damage;
    } else {
      for (let o = 0; o < 4; o++) {
        if (o !== cpuIdx) nextScores[o] -= cand.damage;
      }
    }
    for (let o = 0; o < 4; o++) {
      if (o !== cpuIdx && room.players[o].brownCoins > 0) {
        nextScores[o] -= room.players[o].brownCoins * 2;
      }
    }
    const u = evalStandingsUtility(nextScores, cpuIdx, cpuIdx);
    if (u > bestU) {
      bestU = u;
      best = cand;
    }
  }
  // もしゲームが終了するアガリで、自分が今アガると3位以下に確定し、かつスルーしても十分逆転の余地がある場合は見送る
  const minAfter = (() => {
    const ns = [...scores];
    if (isCatch) ns[best.targetId] -= best.damage;
    else for (let o = 0; o < 4; o++) if (o !== cpuIdx) ns[o] -= best.damage;
    for (let o = 0; o < 4; o++) if (o !== cpuIdx) ns[o] -= room.players[o].brownCoins * 2;
    return Math.min(...ns);
  })();
  if (minAfter <= 0 && bestU < curU - 0.35 && room.deck.length >= 12) {
    return null;
  }
  return best;
}

function chooseBestOpenCandidate(room, cpuIdx) {
  const p = room.players[cpuIdx];
  const cands = findOpenCandidates(p.hand);
  const maxOpen = p.goldCoins > 0 ? 4 : 3;
  if (cands.length === 0 || p.openPairs.length >= maxOpen) return null;

  const unseen = buildUnseenCounts(room, cpuIdx);
  let best = null;
  let bestVal = -Infinity;

  for (const c of cands) {
    const nextPairs = [...p.openPairs, [c.card1, c.card2]];
    // 金コインなしで4組目を開けると通常の3組+手札アガリより遅れるので、まだアガれないなら3組目で止めてコネクトを待つ戦略も比較
    let val = scorePartialPairs(nextPairs);
    // 残った手札の質
    const rest = p.hand.filter((_, idx) => idx !== c.i && idx !== c.j);
    let restPairs = findOpenCandidates(rest).length;
    val += restPairs * 1.8;
    for (const rc of rest) {
      val += cardKeepValue(rc, rest, nextPairs, unseen) * 0.15;
    }
    if (val > bestVal) {
      bestVal = val;
      best = c;
    }
  }
  return best;
}

/**
 * 特殊能力の期待順位ポイント最大化選択
 */
function chooseBestSkillAction(room, cpuIdx) {
  const p = room.players[cpuIdx];
  const scores = room.players.map(pl => pl.score);
  const curU = evalStandingsUtility(scores, cpuIdx);

  const options = [];

  // 1. トラップ（重複不可）
  const trapTargets = [0, 1, 2, 3].filter(o => o !== cpuIdx && room.players[o].brownCoins === 0);
  if (trapTargets.length > 0) {
    let bestT = trapTargets[0];
    let bestGain = -Infinity;
    for (const t of trapTargets) {
      const sHit = [...scores];
      sHit[t] -= 2;
      const oppT = room.players[t];
      const trig = oppT.goldCoins > 0 ? 0.72 : (oppT.openPairs.length >= 3 ? 0.50 : (oppT.openPairs.length === 2 ? 0.64 : 0.72));
      const gain = (evalStandingsUtility(sHit, cpuIdx) - curU) * trig;
      if (gain > bestGain) {
        bestGain = gain;
        bestT = t;
      }
    }
    options.push({ skillId: 'trap', targetId: bestT, score: bestGain });
  }

  // 2. ショット
  const shotTargets = [0, 1, 2, 3].filter(o => o !== cpuIdx && room.players[o].score >= 2);
  if (shotTargets.length > 0) {
    let bestT = shotTargets[0];
    let bestGain = -Infinity;
    for (const t of shotTargets) {
      const sHit = [...scores];
      sHit[t] -= 1;
      let gain = evalStandingsUtility(sHit, cpuIdx) - curU;
      if (room.players[t].score === 2) gain += 0.45;
      if (gain > bestGain) {
        bestGain = gain;
        bestT = t;
      }
    }
    options.push({ skillId: 'shot', targetId: bestT, score: bestGain });
  }

  // 3. ファイト（コネクト3倍）
  {
    const handPairs = findOpenCandidates(p.hand).length;
    const basePot = scorePartialPairs(p.openPairs);
    const winProb = Math.min(0.58, 0.24 + handPairs * 0.12 + (p.hand.length >= 4 ? 0.08 : 0)) * (p.goldCoins > 0 ? 0.65 : 1.0);
    const estYaku = Math.max(1.5, Math.min(4.5, basePot * 0.65 + 1.0));
    const bonusDmg = estYaku * 2;
    const sConn = scores.map((sc, idx) => idx === cpuIdx ? sc : sc - estYaku * 3 - room.players[idx].brownCoins * 2);
    const sNorm = scores.map((sc, idx) => idx === cpuIdx ? sc : sc - estYaku - room.players[idx].brownCoins * 2);
    const gain = (evalStandingsUtility(sConn, cpuIdx) - evalStandingsUtility(sNorm, cpuIdx)) * winProb + bonusDmg * 0.04;
    options.push({ skillId: 'fight', score: gain });
  }

  // 4. ブースト
  if (room.deck.length > 0) {
    const handPairs = findOpenCandidates(p.hand).length;
    const needPairBoost = handPairs === 0 ? 0.42 : 0.26;
    const baseScore = 0.30 + needPairBoost + (p.hand.length <= 3 ? 0.14 : 0);
    options.push({ skillId: 'boost', score: baseScore });
  }

  // 5. スキップ（捨て札を出さずにそのまま手番終了）
  if (p.hand.length >= 2) {
    let dangerMin = Infinity;
    for (const c of p.hand) {
      dangerMin = Math.min(dangerMin, discardDangerPenalty(room, cpuIdx, c));
    }
    if (!Number.isFinite(dangerMin)) dangerMin = 0;
    const handPairs = findOpenCandidates(p.hand).length;
    const score = 0.08 + dangerMin * 0.72 - (handPairs > 0 ? 0.40 : 0.0);
    options.push({ skillId: 'skip', score });
  }

  // 6. バインド（相手がアガった場合の損失期待値から直接評価）
  const bindTargets = [0, 1, 2, 3].filter(o => o !== cpuIdx && room.players[o].goldCoins === 0);
  if (bindTargets.length > 0) {
    let bestT = bindTargets[0];
    let bestGain = -Infinity;
    for (const t of bindTargets) {
      const opp = room.players[t];
      const sLose = scores.map((sc, idx) => idx === t ? sc : sc - 2.5 - room.players[idx].brownCoins * 2);
      const lossPrevented = Math.max(0.2, curU - evalStandingsUtility(sLose, cpuIdx));
      const speedFactor = opp.openPairs.length >= 3 ? 1.50 : (opp.openPairs.length === 2 ? 0.78 : 0.20);
      const rankBonus = scores[t] >= scores[cpuIdx] ? 0.20 : 0.04;
      const gain = lossPrevented * speedFactor + rankBonus;
      if (gain > bestGain) {
        bestGain = gain;
        bestT = t;
      }
    }
    options.push({ skillId: 'bind', targetId: bestT, score: bestGain });
  }

  // 7. ドロップ（捨て札が1枚以上ある相手1人を指定し、最大2枚を自分の手札に加える）
  const dropTargets = [0, 1, 2, 3].filter(o => o !== cpuIdx && room.players[o].discardPile.length >= 1);
  if (dropTargets.length > 0) {
    let bestT = dropTargets[0];
    let bestScore = -Infinity;
    const oldPairs = findOpenCandidates(p.hand).length;
    for (const t of dropTargets) {
      const opp = room.players[t];
      const giveIdxs = chooseDropGiveIndices(room, t, cpuIdx);
      const gained = giveIdxs.map(idx => opp.discardPile[idx]);
      const simHand = [...p.hand, ...gained];
      const newPairs = findOpenCandidates(simHand).length;
      const pairGain = newPairs > oldPairs ? 0.34 : 0.0;
      const countGain = gained.length === 2 ? 0.80 : 0.36;
      const lowHandBonus = p.hand.length <= 3 ? 0.14 : 0.0;
      const rankBonus = scores[t] >= scores[cpuIdx] ? 0.05 : 0.0;
      const sc = countGain + pairGain + lowHandBonus + rankBonus;
      if (sc > bestScore) {
        bestScore = sc;
        bestT = t;
      }
    }
    options.push({ skillId: 'drop', targetId: bestT, score: bestScore });
  }

  // 8. チェンジ（自分の1組目・2組目どちらでも可）
  const changeTargets = [0, 1, 2, 3].filter(o => o !== cpuIdx && room.players[o].openPairs.length >= 1);
  if (changeTargets.length > 0 && p.openPairs.length >= 2) {
    let bestMyIdx = 1;
    let bestT = changeTargets[0];
    let bestOppIdx = 0;
    let bestGain = -Infinity;
    const myBase = scorePartialPairs(p.openPairs);

    for (let myIdx = 0; myIdx < 2; myIdx++) {
      for (const t of changeTargets) {
        const opp = room.players[t];
        const oppBase = scorePartialPairs(opp.openPairs);
        for (let oi = 0; oi < opp.openPairs.length; oi++) {
          const myNext = [...p.openPairs];
          const oppNext = [...opp.openPairs];
          [myNext[myIdx], oppNext[oi]] = [oppNext[oi], myNext[myIdx]];
          const myDiff = scorePartialPairs(myNext) - myBase;
          const oppDrop = oppBase - scorePartialPairs(oppNext);
          const rankWeight = scores[t] >= scores[cpuIdx] ? 0.14 : 0.06;
          const gain = myDiff * 0.22 + Math.max(0, oppDrop) * rankWeight;
          if (gain > bestGain) {
            bestGain = gain;
            bestMyIdx = myIdx;
            bestT = t;
            bestOppIdx = oi;
          }
        }
      }
    }
    options.push({ skillId: 'change', myPairIdx: bestMyIdx, targetId: bestT, pairIdx: bestOppIdx, score: bestGain });
  }

  if (options.length === 0) return null;
  options.sort((a, b) => b.score - a.score);
  return options[0];
}

// ======================== ルーム・ゲーム状態管理 ========================

function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? makeRoomCode() : code;
}

function addLog(room, text, type = 'normal') {
  room.logs.push({ text, type });
  if (room.logs.length > 150) room.logs.shift();
}

function getSkillOptionsForClient(room, playerIdx) {
  const players = room.players;
  const hasBindTarget = players.some((pl, i) => i !== playerIdx && pl.goldCoins === 0);
  const hasTrapTarget = players.some((pl, i) => i !== playerIdx && pl.brownCoins === 0);
  const hasChangeTarget = players.some((pl, i) => i !== playerIdx && pl.openPairs.length >= 1);
  const hasDropTarget = players.some((pl, i) => i !== playerIdx && pl.discardPile.length >= 1);
  const hasShotTarget = players.some((pl, i) => i !== playerIdx && pl.score >= 2);

  return [
    { id: 'boost', name: 'ブースト', desc: '山札からカードを1枚引く。', enabled: room.deck.length > 0, reason: room.deck.length === 0 ? '山札なし' : '' },
    { id: 'fight', name: 'ファイト', desc: '銀コインを1枚得る（コネクト時の点数が3倍）。', enabled: true, reason: '' },
    { id: 'change', name: 'チェンジ', desc: '相手の公開ペア1組と自分の公開ペア1組を交換する。', enabled: hasChangeTarget, reason: hasChangeTarget ? '' : '対象ペアなし' },
    { id: 'skip', name: 'スキップ', desc: '捨て札を出さずにそのまま手番を終了する。', enabled: true, reason: '' },
    { id: 'drop', name: 'ドロップ', desc: '相手1人を指定し、その捨て札から2枚（1枚のみなら1枚）を自分の手札に加える（相手が選択）。', enabled: hasDropTarget, reason: hasDropTarget ? '' : '相手の捨て札なし' },
    { id: 'bind', name: 'バインド', desc: '金コイン未所持の相手1人に金コインを置く（4組オープン必須化）。', enabled: hasBindTarget, reason: hasBindTarget ? '' : '全員所持済み' },
    { id: 'trap', name: 'トラップ', desc: '銅コイン未所持の相手1人に銅コインを置く（重複不可・追加2点）。', enabled: hasTrapTarget, reason: hasTrapTarget ? '' : '全員所持済み' },
    { id: 'shot', name: 'ショット', desc: '持ち点が2点以上の相手1人の持ち点を1点減らす。', enabled: hasShotTarget, reason: hasShotTarget ? '' : '対象なし' }
  ];
}

function serializeGameState(room, viewerIdx) {
  const isTurnViewer = room.currentPlayerIndex === viewerIdx;
  const active = room.players[room.currentPlayerIndex];
  let catchCandidates = [];
  let connectCandidates = [];
  let openCandidates = [];
  let skillOptions = [];
  let myPairOptions = [];
  let targetOptions = [];
  let skillPairOptions = [];
  let skillTargetName = '';

  if (room.status === 'playing' && isTurnViewer && !active.isCpu) {
    if (room.turnPhase === 'drawChoice') {
      catchCandidates = getCatchCandidates(room, viewerIdx);
    } else if (room.turnPhase === 'main') {
      connectCandidates = getConnectCandidates(room, viewerIdx);
      if (active.openPairs.length < 4) {
        openCandidates = findOpenCandidates(active.hand);
      }
    } else if (room.turnPhase === 'skillChoice') {
      skillOptions = getSkillOptionsForClient(room, viewerIdx);
    } else if (room.turnPhase === 'skillMyPair') {
      myPairOptions = active.openPairs.map((pair, index) => ({ index, pair }));
    } else if (room.turnPhase === 'skillTarget') {
      const sid = room.pendingSkill?.skillId;
      targetOptions = room.players
        .map((pl, id) => ({ id, name: pl.name, score: pl.score }))
        .filter(t => {
          if (t.id === viewerIdx) return false;
          const pl = room.players[t.id];
          if (sid === 'bind') return pl.goldCoins === 0;
          if (sid === 'trap') return pl.brownCoins === 0;
          if (sid === 'shot') return pl.score >= 2;
          if (sid === 'drop') return pl.discardPile.length >= 1;
          if (sid === 'change') return pl.openPairs.length >= 1;
          return false;
        });
    } else if (room.turnPhase === 'skillPair' && room.pendingSkill?.targetId !== undefined) {
      const target = room.players[room.pendingSkill.targetId];
      skillTargetName = target?.name || '';
      skillPairOptions = (target?.openPairs || []).map((pair, index) => ({ index, pair }));
    }
  }

  let pendingDrop = null;
  if (room.pendingDrop) {
    const tId = room.pendingDrop.targetId;
    pendingDrop = {
      attackerId: room.pendingDrop.attackerId,
      targetId: tId,
      targetName: room.players[tId]?.name || '',
      requiredCount: room.pendingDrop.requiredCount,
      waitingForMe: tId === viewerIdx
    };
  }

  let result = null;
  if (room.status === 'finished') {
    const lastWinnerId = room.lastWin?.winnerId ?? -1;
    const sorted = room.players
      .map((pl, idx) => ({ idx, name: pl.name, score: pl.score }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.idx === lastWinnerId) return -1;
        if (b.idx === lastWinnerId) return 1;
        return b.idx - a.idx;
      });
    result = sorted.map((item, i) => ({
      rank: i + 1,
      name: item.name,
      score: item.score
    }));
  }

  return {
    code: room.code,
    status: room.status,
    myId: viewerIdx,
    roundCount: room.roundCount,
    deckCount: room.deck.length,
    currentPlayerIndex: room.currentPlayerIndex,
    turnPhase: active?.isCpu && room.status === 'playing' && !room.pendingDrop ? 'cpu' : room.turnPhase,
    players: room.players.map((pl, idx) => ({
      id: idx,
      name: pl.name,
      isCpu: pl.isCpu,
      connected: pl.connected,
      score: pl.score,
      goldCoins: pl.goldCoins,
      silverCoins: pl.silverCoins,
      brownCoins: pl.brownCoins,
      handCount: pl.hand.length,
      hand: idx === viewerIdx ? pl.hand : [],
      openPairs: pl.openPairs,
      discardPile: pl.discardPile
    })),
    catchCandidates,
    connectCandidates,
    openCandidates,
    skillOptions,
    myPairOptions,
    targetOptions,
    skillPairOptions,
    skillTargetName,
    skillId: room.pendingSkill?.skillId || null,
    pendingDrop,
    lastWin: room.lastWin,
    logs: room.logs,
    result
  };
}

function broadcastLobby(room) {
  room.players.forEach((p, idx) => {
    if (!p || p.isCpu || !p.socketId) return;
    io.to(p.socketId).emit('lobbyState', {
      code: room.code,
      isHost: idx === room.hostIndex,
      players: room.players.map((pl, i) => pl ? { name: pl.name, isHost: i === room.hostIndex } : null)
    });
  });
}

function broadcastGame(room) {
  room.players.forEach((p, idx) => {
    if (!p || p.isCpu || !p.socketId) return;
    io.to(p.socketId).emit('gameState', serializeGameState(room, idx));
  });
}

// ======================== ゲーム進行ロジック ========================

function startNewRound(room, starterIdx) {
  room.roundCount += 1;
  room.deck = makeDeck();
  room.currentPlayerIndex = starterIdx;
  room.turnPhase = 'drawChoice';
  room.pendingSkill = null;
  room.pendingDrop = null;

  for (const p of room.players) {
    p.hand = [];
    for (let i = 0; i < 5; i++) p.hand.push(room.deck.pop());
    p.openPairs = [];
    p.discardPile = [];
    p.goldCoins = 0;
    p.silverCoins = 0;
    p.brownCoins = 0;
  }

  addLog(room, `--- ラウンド ${room.roundCount} 開始（${room.players[starterIdx].name} から） ---`, 'important');
  beginTurnForCurrentPlayer(room);
}

function beginTurnForCurrentPlayer(room) {
  const idx = room.currentPlayerIndex;
  const active = room.players[idx];
  room.pendingSkill = null;
  if (active && !active.isCpu && active.connected && getCatchCandidates(room, idx).length === 0) {
    if (room.deck.length > 0) {
      active.hand.push(room.deck.pop());
      addLog(room, `${active.name} がカードを1枚引きました。`);
    }
    room.turnPhase = 'main';
  } else {
    room.turnPhase = 'drawChoice';
  }
  broadcastGame(room);
  scheduleCpuIfNeeded(room);
}

function finishRoundWithWin(room, winnerIdx, winType, winCand) {
  const winner = room.players[winnerIdx];
  const dmg = winCand.damage;

  if (winType === 'キャッチ') {
    room.players[winCand.targetId].score -= dmg;
    addLog(room, `🎉 ${winner.name} が ${winCand.targetName} からキャッチ！ 【${winCand.yakuList.join('、')}】 ${dmg}点ダメージ！`, 'important');
  } else {
    for (let i = 0; i < 4; i++) {
      if (i !== winnerIdx) room.players[i].score -= dmg;
    }
    addLog(room, `🎉 ${winner.name} がコネクト！ 【${winCand.yakuList.join('、')}】 他の全員に${dmg}点ダメージ！`, 'important');
  }

  for (let i = 0; i < 4; i++) {
    if (i !== winnerIdx && room.players[i].brownCoins > 0) {
      const trapDmg = room.players[i].brownCoins * 2;
      room.players[i].score -= trapDmg;
      addLog(room, `🟤 トラップ精算：${room.players[i].name} は追加で${trapDmg}点失いました。`);
    }
  }

  room.lastWin = {
    id: `win_${Date.now()}_${Math.random()}`,
    winnerId: winnerIdx,
    winnerName: winner.name,
    winType,
    yakuList: winCand.yakuList,
    totalScore: winCand.totalScore,
    multiplier: winCand.multiplier || 1,
    finalScore: winType === 'キャッチ' ? winCand.totalScore : dmg,
    pairs4: winCand.pairs4,
    targetName: winCand.targetName || '',
    damage: dmg
  };

  if (room.players.some(p => p.score <= 0)) {
    room.status = 'finished';
    room.turnPhase = 'finished';
    addLog(room, '🏁 持ち点が0点以下のプレイヤーが出たため、ゲーム終了です！', 'important');
    broadcastGame(room);
    return;
  }

  startNewRound(room, 0);
}

function advanceTurn(room) {
  if (room.status !== 'playing') return;
  if (room.deck.length === 0) {
    addLog(room, '山札が尽きたため、このラウンドは引き分け（流局）です。', 'important');
    startNewRound(room, 0);
    return;
  }
  room.currentPlayerIndex = (room.currentPlayerIndex + 1) % 4;
  beginTurnForCurrentPlayer(room);
}

function applySkillEffect(room, playerIdx, skillId, opts = {}) {
  const p = room.players[playerIdx];
  if (skillId === 'boost') {
    if (room.deck.length > 0) p.hand.push(room.deck.pop());
    addLog(room, `✨ ${p.name} が【ブースト】を発動！山札から1枚引きました。`, 'skill');
    room.turnPhase = 'main';
  } else if (skillId === 'fight') {
    p.silverCoins += 1;
    addLog(room, `✨ ${p.name} が【ファイト】を発動！銀コインを獲得（コネクト点数3倍）。`, 'skill');
    room.turnPhase = 'main';
  } else if (skillId === 'skip') {
    addLog(room, `✨ ${p.name} が【スキップ】を発動！捨て札を出さずに手番を終了しました。`, 'skill');
    room.pendingSkill = null;
    advanceTurn(room);
    return true;
  } else if (skillId === 'bind') {
    const t = room.players[opts.targetId];
    t.goldCoins += 1;
    addLog(room, `✨ ${p.name} が ${t.name} に【バインド】を発動！金コインを置きました。`, 'skill');
    room.turnPhase = 'main';
  } else if (skillId === 'trap') {
    const t = room.players[opts.targetId];
    t.brownCoins += 1;
    addLog(room, `✨ ${p.name} が ${t.name} に【トラップ】を発動！銅コインを置きました。`, 'skill');
    room.turnPhase = 'main';
  } else if (skillId === 'shot') {
    const t = room.players[opts.targetId];
    t.score -= 1;
    addLog(room, `✨ ${p.name} が ${t.name} に【ショット】を発動！持ち点を1点減らしました。`, 'skill');
    room.turnPhase = 'main';
  } else if (skillId === 'change') {
    const myIdx = opts.myPairIdx;
    const t = room.players[opts.targetId];
    const oppIdx = opts.pairIdx;
    const myPair = p.openPairs[myIdx];
    const oppPair = t.openPairs[oppIdx];
    p.openPairs[myIdx] = oppPair;
    t.openPairs[oppIdx] = myPair;
    addLog(room, `✨ ${p.name} が【チェンジ】を発動！自分の${myIdx + 1}組目と ${t.name} の${oppIdx + 1}組目を交換しました。`, 'skill');
    room.turnPhase = 'main';
  } else if (skillId === 'drop') {
    const tIdx = opts.targetId;
    const t = room.players[tIdx];
    const reqCount = Math.min(2, t.discardPile.length);
    if (reqCount <= 0) {
      room.turnPhase = 'main';
      return false;
    }
    if (t.isCpu || !t.connected) {
      const idxs = chooseDropGiveIndices(room, tIdx, playerIdx);
      const taken = [];
      for (let k = idxs.length - 1; k >= 0; k--) {
        taken.unshift(t.discardPile.splice(idxs[k], 1)[0]);
      }
      p.hand.push(...taken);
      addLog(room, `✨ ${p.name} が ${t.name} に【ドロップ】を発動！${t.name} の捨て札から${taken.length}枚を手札に加えました。`, 'skill');
      room.turnPhase = 'main';
    } else {
      room.pendingDrop = { attackerId: playerIdx, targetId: tIdx, requiredCount: reqCount };
      room.turnPhase = 'dropWait';
      addLog(room, `✨ ${p.name} が ${t.name} に【ドロップ】を発動！${t.name} の選択待ちです。`, 'skill');
    }
  }
  return false;
}

// ======================== CPU ターン実行 ========================

function scheduleCpuIfNeeded(room) {
  if (room.status !== 'playing' || room.pendingDrop) return;
  const active = room.players[room.currentPlayerIndex];
  if (!active || (!active.isCpu && active.connected)) return;

  if (room.cpuTimer) clearTimeout(room.cpuTimer);
  room.cpuTimer = setTimeout(() => runCpuStep(room), 420);
}

function runCpuStep(room) {
  if (room.status !== 'playing' || room.pendingDrop) return;
  const cpuIdx = room.currentPlayerIndex;
  const p = room.players[cpuIdx];
  if (!p || (!p.isCpu && p.connected)) return;

  if (room.turnPhase === 'drawChoice') {
    const catchCands = getCatchCandidates(room, cpuIdx);
    const bestCatch = chooseBestWinCandidate(room, cpuIdx, catchCands, true);
    if (bestCatch) {
      finishRoundWithWin(room, cpuIdx, 'キャッチ', bestCatch);
      return;
    }
    if (room.deck.length === 0) {
      advanceTurn(room);
      return;
    }
    p.hand.push(room.deck.pop());
    addLog(room, `${p.name} がカードを1枚引きました。`);
    room.turnPhase = 'main';
    broadcastGame(room);
    scheduleCpuIfNeeded(room);
    return;
  }

  if (room.turnPhase === 'main') {
    const connCands = getConnectCandidates(room, cpuIdx);
    const bestConn = chooseBestWinCandidate(room, cpuIdx, connCands, false);
    if (bestConn) {
      finishRoundWithWin(room, cpuIdx, 'コネクト', bestConn);
      return;
    }

    const bestOpen = chooseBestOpenCandidate(room, cpuIdx);
    const maxOpen = p.goldCoins > 0 ? 4 : 3;
    if (bestOpen && p.openPairs.length < maxOpen) {
      // 既に3組オープン（金コインなし）で、手札でまだ役ができない場合は4組目を開けるか確認
      const hi = Math.max(bestOpen.i, bestOpen.j);
      const lo = Math.min(bestOpen.i, bestOpen.j);
      const cHi = p.hand.splice(hi, 1)[0];
      const cLo = p.hand.splice(lo, 1)[0];
      p.openPairs.push([cLo, cHi]);
      if (room.deck.length > 0) p.hand.push(room.deck.pop());
      addLog(room, `${p.name} がペア [${cLo.suit}${cLo.rank}, ${cHi.suit}${cHi.rank}] をオープンしました。`);

      if (p.openPairs.length === 2) {
        room.turnPhase = 'skillChoice';
        broadcastGame(room);
        scheduleCpuIfNeeded(room);
        return;
      }
      broadcastGame(room);
      scheduleCpuIfNeeded(room);
      return;
    }

    if (p.hand.length <= 1) {
      addLog(room, `${p.name} はパスしました。`);
      advanceTurn(room);
      return;
    }

    const dIdx = chooseBestDiscardIndex(room, cpuIdx);
    const discarded = p.hand.splice(dIdx, 1)[0];
    p.discardPile.push(discarded);
    addLog(room, `${p.name} が ${discarded.suit}${discarded.rank} を捨てました。`);
    advanceTurn(room);
    return;
  }

  if (room.turnPhase === 'skillChoice') {
    const choice = chooseBestSkillAction(room, cpuIdx);
    let advanced = false;
    if (!choice) {
      addLog(room, `${p.name} は特殊能力を使用しませんでした。`);
      room.turnPhase = 'main';
    } else {
      advanced = Boolean(applySkillEffect(room, cpuIdx, choice.skillId, choice));
    }
    if (!advanced) {
      broadcastGame(room);
      scheduleCpuIfNeeded(room);
    }
    return;
  }
}

// ======================== Socket.IO イベント ========================

io.on('connection', socket => {
  socket.on('createRoom', ({ name, initialScore }) => {
    const cleanName = String(name || 'プレイヤー1').trim().slice(0, 16) || 'プレイヤー1';
    const initSc = Math.min(1000, Math.max(1, parseInt(initialScore, 10) || 17));
    const code = makeRoomCode();
    const room = {
      code,
      hostIndex: 0,
      initialScore: initSc,
      status: 'lobby',
      roundCount: 0,
      deck: [],
      currentPlayerIndex: 0,
      turnPhase: 'drawChoice',
      pendingSkill: null,
      pendingDrop: null,
      lastWin: null,
      logs: [],
      cpuTimer: null,
      players: [
        { name: cleanName, socketId: socket.id, isCpu: false, connected: true, score: initSc, hand: [], openPairs: [], discardPile: [], goldCoins: 0, silverCoins: 0, brownCoins: 0 },
        null, null, null
      ]
    };
    rooms.set(code, room);
    socketToRoom.set(socket.id, { code, playerIndex: 0 });
    socket.emit('joinedRoom', { code, playerIndex: 0 });
    socket.emit('notice', { message: '部屋を作成しました。参加者が入ったらゲームを開始してください。' });
    broadcastLobby(room);
  });

  socket.on('joinRoom', ({ name, code }) => {
    const cleanCode = String(code || '').trim().toUpperCase();
    const room = rooms.get(cleanCode);
    if (!room) {
      socket.emit('notice', { message: '部屋が見つかりませんでした。', isError: true });
      return;
    }
    const cleanName = String(name || 'プレイヤー').trim().slice(0, 16) || 'プレイヤー';
    if (room.status === 'lobby') {
      const emptyIdx = room.players.findIndex(p => p === null);
      if (emptyIdx === -1) {
        socket.emit('notice', { message: '部屋が満員です。', isError: true });
        return;
      }
      room.players[emptyIdx] = {
        name: cleanName, socketId: socket.id, isCpu: false, connected: true,
        score: room.initialScore, hand: [], openPairs: [], discardPile: [], goldCoins: 0, silverCoins: 0, brownCoins: 0
      };
      socketToRoom.set(socket.id, { code: cleanCode, playerIndex: emptyIdx });
      socket.emit('joinedRoom', { code: cleanCode, playerIndex: emptyIdx });
      broadcastLobby(room);
    } else {
      // 切断中の席への再参加サポート
      const discIdx = room.players.findIndex(p => p && !p.isCpu && !p.connected && p.name === cleanName);
      if (discIdx !== -1) {
        room.players[discIdx].socketId = socket.id;
        room.players[discIdx].connected = true;
        socketToRoom.set(socket.id, { code: cleanCode, playerIndex: discIdx });
        socket.emit('joinedRoom', { code: cleanCode, playerIndex: discIdx });
        broadcastGame(room);
        return;
      }
      socket.emit('notice', { message: 'ゲームは既に開始されています。', isError: true });
    }
  });

  socket.on('startGame', () => {
    const info = socketToRoom.get(socket.id);
    if (!info) return;
    const room = rooms.get(info.code);
    if (!room || room.status !== 'lobby' || info.playerIndex !== room.hostIndex) return;

    for (let i = 0; i < 4; i++) {
      if (!room.players[i]) {
        room.players[i] = {
          name: `CPU ${i + 1}`, socketId: null, isCpu: true, connected: false,
          score: room.initialScore, hand: [], openPairs: [], discardPile: [], goldCoins: 0, silverCoins: 0, brownCoins: 0
        };
      }
    }
    room.status = 'playing';
    startNewRound(room, 0);
  });

  socket.on('action', payload => {
    const info = socketToRoom.get(socket.id);
    if (!info) return;
    const room = rooms.get(info.code);
    if (!room || room.status !== 'playing') return;

    const pIdx = info.playerIndex;
    const p = room.players[pIdx];
    const type = payload?.type;

    if (type === 'dropGive' && room.pendingDrop && room.pendingDrop.targetId === pIdx) {
      const reqCount = Math.min(room.pendingDrop.requiredCount, p.discardPile.length);
      const raw = Array.isArray(payload.indices) ? payload.indices.map(Number) : [];
      const uniq = [...new Set(raw)].filter(idx => Number.isInteger(idx) && idx >= 0 && idx < p.discardPile.length);
      if (uniq.length !== reqCount) return;
      uniq.sort((a, b) => a - b);
      const attacker = room.players[room.pendingDrop.attackerId];
      const taken = [];
      for (let k = uniq.length - 1; k >= 0; k--) {
        taken.unshift(p.discardPile.splice(uniq[k], 1)[0]);
      }
      attacker.hand.push(...taken);
      addLog(room, `${p.name} が捨て札から${taken.length}枚を選び、${attacker.name} の手札に加えました。`);
      room.pendingDrop = null;
      room.turnPhase = 'main';
      broadcastGame(room);
      scheduleCpuIfNeeded(room);
      return;
    }

    if (room.currentPlayerIndex !== pIdx || room.pendingDrop) return;

    if (type === 'draw' && room.turnPhase === 'drawChoice') {
      if (room.deck.length === 0) {
        advanceTurn(room);
        return;
      }
      p.hand.push(room.deck.pop());
      addLog(room, `${p.name} がカードを1枚引きました。`);
      room.turnPhase = 'main';
      broadcastGame(room);
      return;
    }

    if (type === 'catch' && room.turnPhase === 'drawChoice') {
      const cands = getCatchCandidates(room, pIdx);
      const chosen = cands.find(c => c.id === payload.candidateId);
      if (chosen) finishRoundWithWin(room, pIdx, 'キャッチ', chosen);
      return;
    }

    if (type === 'connect' && room.turnPhase === 'main') {
      const cands = getConnectCandidates(room, pIdx);
      const chosen = cands.find(c => c.id === payload.candidateId);
      if (chosen) finishRoundWithWin(room, pIdx, 'コネクト', chosen);
      return;
    }

    if (type === 'open' && room.turnPhase === 'main') {
      const i = Number(payload.i);
      const j = Number(payload.j);
      if (!Number.isInteger(i) || !Number.isInteger(j) || i === j || i < 0 || j < 0 || i >= p.hand.length || j >= p.hand.length) return;
      if (p.openPairs.length >= 4 || !isPair(p.hand[i], p.hand[j])) return;
      const hi = Math.max(i, j);
      const lo = Math.min(i, j);
      const cHi = p.hand.splice(hi, 1)[0];
      const cLo = p.hand.splice(lo, 1)[0];
      p.openPairs.push([cLo, cHi]);
      if (room.deck.length > 0) p.hand.push(room.deck.pop());
      addLog(room, `${p.name} がペア [${cLo.suit}${cLo.rank}, ${cHi.suit}${cHi.rank}] をオープンしました。`);
      if (p.openPairs.length === 2) room.turnPhase = 'skillChoice';
      broadcastGame(room);
      return;
    }

    if (type === 'discard' && room.turnPhase === 'main') {
      const idx = Number(payload.index);
      if (p.hand.length <= 1 || !Number.isInteger(idx) || idx < 0 || idx >= p.hand.length) return;
      const card = p.hand.splice(idx, 1)[0];
      p.discardPile.push(card);
      addLog(room, `${p.name} が ${card.suit}${card.rank} を捨てました。`);
      advanceTurn(room);
      return;
    }

    if (type === 'pass' && room.turnPhase === 'main' && p.hand.length <= 1) {
      addLog(room, `${p.name} はパスしました。`);
      advanceTurn(room);
      return;
    }

    if (type === 'skipSkill' && room.turnPhase === 'skillChoice') {
      addLog(room, `${p.name} は特殊能力を使用しませんでした。`);
      room.turnPhase = 'main';
      broadcastGame(room);
      return;
    }

    if (type === 'cancelSkillSelection' && ['skillMyPair', 'skillTarget', 'skillPair'].includes(room.turnPhase)) {
      room.pendingSkill = null;
      room.turnPhase = 'skillChoice';
      broadcastGame(room);
      return;
    }

    if (type === 'chooseSkill' && room.turnPhase === 'skillChoice') {
      const skillId = payload.skillId;
      const opt = getSkillOptionsForClient(room, pIdx).find(s => s.id === skillId && s.enabled);
      if (!opt) return;
      if (['boost', 'fight', 'skip'].includes(skillId)) {
        const advanced = Boolean(applySkillEffect(room, pIdx, skillId));
        if (!advanced) broadcastGame(room);
      } else if (skillId === 'change') {
        room.pendingSkill = { skillId };
        room.turnPhase = 'skillMyPair';
        broadcastGame(room);
      } else {
        room.pendingSkill = { skillId };
        room.turnPhase = 'skillTarget';
        broadcastGame(room);
      }
      return;
    }

    if (type === 'skillMyPair' && room.turnPhase === 'skillMyPair' && room.pendingSkill?.skillId === 'change') {
      const myIdx = Number(payload.myPairIdx);
      if (!Number.isInteger(myIdx) || myIdx < 0 || myIdx >= p.openPairs.length) return;
      room.pendingSkill.myPairIdx = myIdx;
      room.turnPhase = 'skillTarget';
      broadcastGame(room);
      return;
    }

    if (type === 'skillTarget' && room.turnPhase === 'skillTarget' && room.pendingSkill) {
      const targetId = Number(payload.targetId);
      if (!Number.isInteger(targetId) || targetId < 0 || targetId >= 4 || targetId === pIdx) return;
      const sid = room.pendingSkill.skillId;
      const target = room.players[targetId];
      if (sid === 'bind' && target.goldCoins > 0) return;
      if (sid === 'trap' && target.brownCoins > 0) return;
      if (sid === 'shot' && target.score < 2) return;
      if (sid === 'drop' && target.discardPile.length < 1) return;
      if (sid === 'change' && target.openPairs.length < 1) return;

      if (['bind', 'trap', 'shot', 'drop'].includes(sid)) {
        applySkillEffect(room, pIdx, sid, { targetId });
        room.pendingSkill = null;
        broadcastGame(room);
      } else {
        room.pendingSkill.targetId = targetId;
        room.turnPhase = 'skillPair';
        broadcastGame(room);
      }
      return;
    }

    if (type === 'skillPair' && room.turnPhase === 'skillPair' && room.pendingSkill) {
      const pairIdx = Number(payload.pairIdx);
      const target = room.players[room.pendingSkill.targetId];
      if (!target || !Number.isInteger(pairIdx) || pairIdx < 0 || pairIdx >= target.openPairs.length) return;
      applySkillEffect(room, pIdx, room.pendingSkill.skillId, {
        targetId: room.pendingSkill.targetId,
        pairIdx,
        myPairIdx: room.pendingSkill.myPairIdx
      });
      room.pendingSkill = null;
      broadcastGame(room);
      return;
    }

  });

  socket.on('disconnect', () => {
    const info = socketToRoom.get(socket.id);
    if (!info) return;
    socketToRoom.delete(socket.id);
    const room = rooms.get(info.code);
    if (!room) return;
    const p = room.players[info.playerIndex];
    if (!p) return;
    p.connected = false;
    p.socketId = null;
    if (room.status === 'playing') {
      addLog(room, `${p.name} が切断したため、CPUが代行します。`);
      if (room.pendingDrop && room.pendingDrop.targetId === info.playerIndex) {
        const attacker = room.players[room.pendingDrop.attackerId];
        if (p.discardPile.length > 0 && attacker) {
          const idxs = chooseDropGiveIndices(room, info.playerIndex, room.pendingDrop.attackerId);
          const taken = [];
          for (let k = idxs.length - 1; k >= 0; k--) {
            taken.unshift(p.discardPile.splice(idxs[k], 1)[0]);
          }
          attacker.hand.push(...taken);
        }
        room.pendingDrop = null;
        room.turnPhase = 'main';
      }
      broadcastGame(room);
      scheduleCpuIfNeeded(room);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Catch & Connect server running on http://localhost:${PORT}`);
});