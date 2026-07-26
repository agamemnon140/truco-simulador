/**
 * CONSELHEIRO ("advisor"): recebe um cenario completo — cartas vistas, placar e
 * estado de aposta — e recomenda um curso de acao, estimando para CADA acao
 * legal do heroi:
 *   - a chance de vencer a MAO atual;
 *   - a distribuicao de PONTOS da mao (com quantos pontos ganha/perde);
 *   - a chance de vencer o JOGO (partida ate 12), convoluindo a distribuicao
 *     de pontos com a tabela de partida pre-computada (./matchTable).
 *
 * A "inteligencia" e a busca exaustiva sobre as acoes + Monte Carlo sobre os
 * mundos possiveis (./worlds.ts), com a politica mais forte (melhorada_5)
 * jogando TODOS os assentos dali em diante — inclusive o proprio heroi — via
 * rollout com apostas (./bettingRollout.ts).
 *
 * O ranking e por P(vencer o jogo): maximizar pontos da mao NAO e o mesmo que
 * maximizar a chance na partida (ex.: com 11 pontos, pontos extras nao valem
 * nada e correr do truco pode ser otimo).
 *
 * Fixado em Truco Paulista 2v2 (equipes por paridade do assento: 0+2 vs 1+3).
 */

import {
  BettingState,
  acceptRaise,
  canPropose,
  currentValue,
  nextLevel,
} from "../core/betting.js";
import { shuffle } from "../core/deck.js";
import { cardStrength, manilhaRank } from "../core/ranking.js";
import { RuleSet, TRUCO_PAULISTA } from "../core/rules.js";
import {
  Card,
  Rank,
  Seat,
  TeamId,
  cardToString,
  cardsEqual,
} from "../core/types.js";
import { Play } from "../core/vaza.js";
import { PlayerView } from "../players/player.js";
import { seededRng } from "../training/rng.js";
import {
  BettingFlags,
  HandOutcome,
  OpeningProposal,
  playoutWorldWithBetting,
} from "./bettingRollout.js";
import { CalcScenario, buildPlays, validate as validateCards } from "./calcApi.js";
import { PolicyId, makePolicyPlayer } from "./rollout.js";
import { remainingBySeat, unknownCards } from "./worlds.js";

const RULES: RuleSet = TRUCO_PAULISTA;

/** Tabela de partida: P(minha equipe vencer o jogo) dado o placar e a mao. */
export interface MatchTable {
  /** `myTeamIsMao` = minha equipe abre a PROXIMA mao. Placares 0..pointsToWin-1. */
  pWin(myScore: number, oppScore: number, myTeamIsMao: boolean): number;
}

/** Cenario do conselheiro: o da calculadora + placar + estado de aposta. */
export interface AdviseScenario extends CalcScenario {
  /** Pontos da MINHA equipe (0..11). */
  myScore: number;
  /** Pontos da equipe adversaria (0..11). */
  oppScore: number;
  /** Nivel de aumento ja ACEITO (-1 = mao valendo o base; 0..3 = Truco..Doze). */
  acceptedLevel: number;
  /** Equipe que fez o ultimo aumento aceito (null se acceptedLevel = -1). */
  lastRaiserTeam: TeamId | null;
  /** Proposta PENDENTE que o heroi deve responder (nivel = acceptedLevel+1). */
  pending?: { proposerSeat: Seat };
  /**
   * Mao do parceiro, se conhecida. OBRIGATORIA na decisao de mao de onze (a
   * dupla de 11 consulta as duas maos); opcional nos demais cenarios.
   */
  partnerHand?: Card[];
}

/** Acao legal do heroi no cenario. */
export type AdviseAction =
  | { type: "playCard"; card: Card }
  | { type: "raise"; levelIndex: number; levelName: string }
  | { type: "accept" }
  | { type: "run" }
  | { type: "onzePlay" }
  | { type: "onzeFold" };

/** Avaliacao de uma acao. */
export interface ActionEval {
  action: AdviseAction;
  /** Rotulo pronto para a UI, ex.: "Jogar 7♣", "Pedir Truco". */
  label: string;
  pWinHand: number;
  pTieHand: number;
  pLossHand: number;
  /** Distribuicao de pontos da mao: delta > 0 a favor, < 0 contra, 0 anulada. */
  pointsDist: { delta: number; p: number }[];
  /** Saldo esperado de pontos da mao. */
  evPoints: number;
  /** Chance de vencer a PARTIDA apos esta acao (criterio do ranking). */
  pWinMatch: number;
  samples: number;
}

export type AdviseMode = "play" | "pending" | "maoDeOnze" | "blind";

export interface AdviseResult {
  manilha: Rank;
  /** Assento a agir no cenario (rotacao do lider). */
  acting: Seat;
  mode: AdviseMode;
  /** Valor atual da mao no cenario. */
  handValue: number;
  /** Acoes avaliadas, ordenadas por pWinMatch (melhor primeiro). */
  actions: ActionEval[];
  /** A melhor acao (= actions[0]), ou null (modo blind). */
  recommended: ActionEval | null;
  notes: string[];
}

export interface AdviseOptions {
  /** Amostras de Monte Carlo por acao. Default 2000. */
  samples?: number;
  /** Semente para reprodutibilidade. Default 42. */
  seed?: number;
  /** Politica dos rollouts (todos os assentos). Default "melhorada_5". */
  policy?: PolicyId;
}

/** Equipe do assento (duplas cruzadas): 0+2 vs 1+3. */
const teamOf = (s: Seat): TeamId => s % 2;
const TEAM_OF_SEAT: readonly TeamId[] = [0, 1, 0, 1];

interface DerivedState {
  betting: BettingState;
  flags: BettingFlags;
  currentLeader: Seat;
  acting: Seat;
  completedVazaPlays: Play[][];
  completedResults: ReturnType<typeof buildPlays>["completedVazaResults"];
  currentVazaPlays: Play[];
  myTeam: TeamId;
  oppTeam: TeamId;
}

function deriveState(sc: AdviseScenario): DerivedState {
  const myTeam = teamOf(sc.seat);
  const oppTeam: TeamId = myTeam === 0 ? 1 : 0;
  const { completedVazaPlays, completedVazaResults, currentVazaPlays, currentLeader } =
    buildPlays(sc, TEAM_OF_SEAT);
  const acting = (currentLeader + currentVazaPlays.length) % RULES.numPlayers;

  const threshold = RULES.pointsToWin - 1;
  const onzeMine = sc.myScore === threshold;
  const onzeOpp = sc.oppScore === threshold;
  const onzeActive = RULES.maoDeOnze && (onzeMine || onzeOpp);
  const onzeBoth = onzeMine && onzeOpp;
  const flags: BettingFlags = {
    noTruco: onzeActive,
    blind: onzeBoth,
    effectiveBase: onzeActive && !onzeBoth ? RULES.maoDeOnzeValue : RULES.baseValue,
  };
  return {
    betting: { level: sc.acceptedLevel, lastRaiser: sc.lastRaiserTeam },
    flags,
    currentLeader,
    acting,
    completedVazaPlays,
    completedResults: completedVazaResults,
    currentVazaPlays,
    myTeam,
    oppTeam,
  };
}

/** Validacoes especificas do conselheiro (alem das da calculadora). */
function validateAdvise(sc: AdviseScenario, st: DerivedState): void {
  const max = RULES.pointsToWin - 1;
  for (const [nome, v] of [
    ["meu placar", sc.myScore],
    ["placar deles", sc.oppScore],
  ] as const) {
    if (!Number.isInteger(v) || v < 0 || v > max) {
      throw new Error(`Placar invalido (${nome}: ${v}); esperado inteiro 0..${max}.`);
    }
  }

  const nLevels = RULES.bettingLevels.length;
  if (
    !Number.isInteger(sc.acceptedLevel) ||
    sc.acceptedLevel < -1 ||
    sc.acceptedLevel >= nLevels
  ) {
    throw new Error(`Nivel aceito invalido: ${sc.acceptedLevel} (esperado -1..${nLevels - 1}).`);
  }
  if (sc.acceptedLevel >= 0 && sc.lastRaiserTeam === null) {
    throw new Error("Com aumento aceito, informe qual equipe pediu o ultimo aumento.");
  }
  if (sc.acceptedLevel < 0 && sc.lastRaiserTeam !== null) {
    throw new Error("Sem aumento aceito, nao ha 'ultimo aumento' — deixe em branco.");
  }

  if (st.flags.noTruco && (sc.acceptedLevel >= 0 || sc.pending)) {
    throw new Error("Mao de onze: nao ha truco (nem aceito, nem pendente).");
  }

  if (sc.pending) {
    const p = sc.pending.proposerSeat;
    if (p < 0 || p >= RULES.numPlayers) {
      throw new Error(`Assento do proponente invalido: ${p}.`);
    }
    const pTeam = teamOf(p);
    if (pTeam === st.myTeam) {
      throw new Error("A proposta pendente deve vir da equipe adversaria.");
    }
    if (sc.lastRaiserTeam === pTeam) {
      throw new Error(
        "Equipe que fez o ultimo aumento aceito nao pode propor de novo — cenario incoerente.",
      );
    }
    if (sc.acceptedLevel >= nLevels - 1) {
      throw new Error("A aposta ja esta no maximo; nao ha proposta possivel.");
    }
    // Quem responde e o primeiro adversario apos o proponente; deve ser o heroi.
    if ((p + 1) % RULES.numPlayers !== sc.seat) {
      throw new Error(
        "Quem responde a proposta e o primeiro adversario apos o proponente — " +
          "neste cenario nao e voce.",
      );
    }
    // Proposta acontece na vez de jogar do proponente.
    if (st.acting !== p) {
      throw new Error(
        `Proposta pendente fora de hora: a vez de jogar e do assento ${st.acting}, ` +
          `mas o proponente e ${p}.`,
      );
    }
  }

  if (sc.partnerHand) {
    const partner = (sc.seat + 2) % RULES.numPlayers;
    const expected = remainingBySeat(makeBaseView(sc, st))[partner]!;
    if (sc.partnerHand.length !== expected) {
      throw new Error(
        `Mao do parceiro tem ${sc.partnerHand.length} carta(s); esperado ${expected}.`,
      );
    }
    const seen: Card[] = [
      sc.vira,
      ...sc.hand,
      ...sc.completedVazas.flat(),
      ...sc.currentVaza,
    ];
    for (const c of sc.partnerHand) {
      if (seen.some((s) => cardsEqual(s, c))) {
        throw new Error(`Carta do parceiro repetida no cenario: ${cardToString(c)}.`);
      }
    }
    for (let i = 0; i < sc.partnerHand.length; i++) {
      for (let j = i + 1; j < sc.partnerHand.length; j++) {
        if (cardsEqual(sc.partnerHand[i]!, sc.partnerHand[j]!)) {
          throw new Error(`Carta repetida na mao do parceiro: ${cardToString(sc.partnerHand[i]!)}.`);
        }
      }
    }
  }
}

function makeBaseView(sc: AdviseScenario, st: DerivedState): PlayerView {
  const scores = new Array<number>(RULES.numTeams).fill(0);
  scores[st.myTeam] = sc.myScore;
  scores[st.oppTeam] = sc.oppScore;
  return {
    seat: sc.seat,
    team: st.myTeam,
    hand: sc.hand,
    vira: sc.vira,
    manilha: manilhaRank(sc.vira, RULES),
    rules: RULES,
    scores,
    teamOfSeat: TEAM_OF_SEAT,
    completedVazaPlays: st.completedVazaPlays,
    completedVazaResults: st.completedResults,
    currentVazaPlays: st.currentVazaPlays,
    handValue:
      st.betting.level < 0 ? st.flags.effectiveBase : currentValue(st.betting, RULES),
    blind: st.flags.blind,
  };
}

/**
 * Materializa os mundos (Monte Carlo). Se a mao do parceiro for conhecida,
 * condiciona nela (sorteia apenas as maos adversarias).
 */
function materializeWorlds(
  view: PlayerView,
  sc: AdviseScenario,
  opts: AdviseOptions,
): Card[][][] {
  const samples = opts.samples ?? 2000;
  const seed = opts.seed ?? 42;
  const n = RULES.numPlayers;
  const remaining = remainingBySeat(view);
  let unknown = unknownCards(view);
  const partner = (sc.seat + 2) % n;

  if (sc.partnerHand) {
    unknown = unknown.filter((c) => !sc.partnerHand!.some((p) => cardsEqual(p, c)));
  }

  const worlds: Card[][][] = [];
  for (let i = 0; i < samples; i++) {
    const rng = seededRng(seed + i);
    const shuffled = shuffle(unknown, rng);
    const hands: Card[][] = Array.from({ length: n }, () => []);
    hands[sc.seat] = view.hand.slice();
    if (sc.partnerHand) hands[partner] = sc.partnerHand.slice();
    let idx = 0;
    for (let s = 0; s < n; s++) {
      if (s === sc.seat || (sc.partnerHand && s === partner)) continue;
      hands[s] = shuffled.slice(idx, idx + remaining[s]!);
      idx += remaining[s]!;
    }
    worlds.push(hands);
  }
  return worlds;
}

/** Descreve as acoes legais do heroi no cenario. */
function enumerateActions(sc: AdviseScenario, st: DerivedState): {
  mode: AdviseMode;
  actions: AdviseAction[];
  notes: string[];
} {
  const notes: string[] = [];

  if (st.flags.blind) {
    return {
      mode: "blind",
      actions: [],
      notes: [
        "11×11: a mao e jogada fechada (ninguem ve as proprias cartas), vale 1, sem truco — nao ha decisao a aconselhar.",
      ],
    };
  }

  if (sc.pending) {
    const proposalIdx = sc.acceptedLevel + 1;
    const actions: AdviseAction[] = [{ type: "accept" }, { type: "run" }];
    if (proposalIdx < RULES.bettingLevels.length - 1) {
      const counter = RULES.bettingLevels[proposalIdx + 1]!;
      actions.push({ type: "raise", levelIndex: proposalIdx + 1, levelName: counter.name });
    }
    return { mode: "pending", actions, notes };
  }

  const nothingPlayed =
    sc.completedVazas.length === 0 && sc.currentVaza.length === 0;
  const onzeDecision =
    st.flags.noTruco &&
    sc.myScore === RULES.pointsToWin - 1 &&
    nothingPlayed;

  if (onzeDecision) {
    if (!sc.partnerHand) {
      throw new Error(
        "Mao de onze: informe a mao do parceiro (a dupla de 11 consulta as duas maos).",
      );
    }
    const actions: AdviseAction[] = [{ type: "onzeFold" }];
    if (st.acting === sc.seat) {
      // Voce abre a mao: "jogar" = escolher a carta de abertura.
      for (const card of distinctByStrength(sc)) actions.push({ type: "playCard", card });
    } else {
      actions.push({ type: "onzePlay" });
      notes.push("Quem abre a mao e outro assento; ao jogar, todos seguem a politica do rollout.");
    }
    return { mode: "maoDeOnze", actions, notes };
  }

  if (st.acting !== sc.seat) {
    throw new Error(
      `Nao e a sua vez (assento a jogar = ${st.acting}). Complete as jogadas anteriores no cenario.`,
    );
  }
  if (st.flags.noTruco && sc.oppScore === RULES.pointsToWin - 1) {
    notes.push("Mao de onze deles: assume-se que decidiram jogar (mao vale 3, sem truco).");
  }
  const actions: AdviseAction[] = distinctByStrength(sc).map((card) => ({
    type: "playCard",
    card,
  }));
  if (!st.flags.noTruco && canPropose(st.betting, st.myTeam, RULES)) {
    const lvl = nextLevel(st.betting, RULES);
    if (lvl) actions.push({ type: "raise", levelIndex: lvl.index, levelName: lvl.name });
  }
  return { mode: "play", actions, notes };
}

/** Cartas da mao do heroi com forcas distintas (evita avaliar duplicatas). */
function distinctByStrength(sc: AdviseScenario): Card[] {
  const out: Card[] = [];
  const seen = new Set<number>();
  for (const card of sc.hand) {
    const s = cardStrength(card, sc.vira, RULES);
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(card);
  }
  return out;
}

function labelOf(a: AdviseAction, sc: AdviseScenario, st: DerivedState): string {
  switch (a.type) {
    case "playCard":
      return `Jogar ${cardToString(a.card)}`;
    case "raise": {
      const isCounter = !!sc.pending;
      const value = RULES.bettingLevels[a.levelIndex]!.value;
      return isCounter
        ? `Aumentar para ${a.levelName} (${value})`
        : `Pedir ${a.levelName} (${value})`;
    }
    case "accept": {
      const value = RULES.bettingLevels[sc.acceptedLevel + 1]!.value;
      return `Aceitar (mao passa a valer ${value})`;
    }
    case "run": {
      const forfeit =
        sc.acceptedLevel < 0
          ? st.flags.effectiveBase
          : RULES.bettingLevels[sc.acceptedLevel]!.value;
      return `Correr (entrega ${forfeit})`;
    }
    case "onzePlay":
      return `Jogar a mao de onze (vale ${RULES.maoDeOnzeValue})`;
    case "onzeFold":
      return `Correr da mao de onze (entrega ${RULES.baseValue})`;
  }
}

/** Convolucao da distribuicao de pontos com a tabela de partida. */
export function convolveWithTable(
  pointsDist: { delta: number; p: number }[],
  sc: { myScore: number; oppScore: number; maoSeat: Seat; seat: Seat },
  table: MatchTable,
): number {
  const nextMaoSeat = (sc.maoSeat + 1) % RULES.numPlayers;
  const myTeamIsMaoNext = teamOf(nextMaoSeat) === teamOf(sc.seat);
  let p = 0;
  for (const { delta, p: pd } of pointsDist) {
    const my = sc.myScore + Math.max(0, delta);
    const opp = sc.oppScore + Math.max(0, -delta);
    let pw: number;
    if (my >= RULES.pointsToWin) pw = 1;
    else if (opp >= RULES.pointsToWin) pw = 0;
    else pw = table.pWin(my, opp, myTeamIsMaoNext);
    p += pd * pw;
  }
  return p;
}

/** Desfecho deterministico (sem rollout): correr / correr da mao de onze. */
function deterministicOutcome(
  a: AdviseAction,
  sc: AdviseScenario,
  st: DerivedState,
): HandOutcome | null {
  if (a.type === "run") {
    const forfeit =
      sc.acceptedLevel < 0
        ? st.flags.effectiveBase
        : RULES.bettingLevels[sc.acceptedLevel]!.value;
    return { winner: st.oppTeam, points: forfeit, reason: "run" };
  }
  if (a.type === "onzeFold") {
    return { winner: st.oppTeam, points: RULES.baseValue, reason: "fold" };
  }
  return null;
}

/**
 * Avalia o cenario: enumera as acoes legais, estima cada uma por Monte Carlo
 * (mundos COMPARTILHADOS entre as acoes) e ranqueia por P(vencer o jogo).
 */
export async function adviseScenario(
  scenario: AdviseScenario,
  table: MatchTable,
  opts: AdviseOptions = {},
): Promise<AdviseResult> {
  validateCards(scenario);
  const st = deriveState(scenario);
  validateAdvise(scenario, st);
  const view = makeBaseView(scenario, st);

  // Consistencia da mao do heroi (mesma checagem da calculadora).
  const heroPlayedInCurrent = st.currentVazaPlays.some((p) => p.seat === scenario.seat);
  const heroPlayed = st.completedVazaPlays.length + (heroPlayedInCurrent ? 1 : 0);
  const expectedHand = RULES.cardsPerPlayer - heroPlayed;
  if (scenario.hand.length !== expectedHand) {
    throw new Error(
      `Mao do heroi tem ${scenario.hand.length} carta(s), mas o esperado e ${expectedHand} ` +
        `(${RULES.cardsPerPlayer} - ${heroPlayed} ja jogada(s)).`,
    );
  }

  const { mode, actions, notes } = enumerateActions(scenario, st);
  const result: AdviseResult = {
    manilha: view.manilha,
    acting: st.acting,
    mode,
    handValue: view.handValue,
    actions: [],
    recommended: null,
    notes,
  };
  if (actions.length === 0) return result;

  const policy: PolicyId = opts.policy ?? "melhorada_5";
  const playerRng = seededRng((opts.seed ?? 42) + 7);
  const player = makePolicyPlayer(policy, playerRng);
  const worlds = materializeWorlds(view, scenario, opts);

  for (const action of actions) {
    const det = deterministicOutcome(action, scenario, st);
    const counts = new Map<number, number>();
    let win = 0;
    let tie = 0;
    let loss = 0;
    let samples: number;

    if (det) {
      samples = 1;
      const delta = det.winner === null ? 0 : det.winner === st.myTeam ? det.points : -det.points;
      counts.set(delta, 1);
      if (det.winner === null) tie = 1;
      else if (det.winner === st.myTeam) win = 1;
      else loss = 1;
    } else {
      // Consequencia imediata da acao sobre view/aposta/lider.
      let actionView = view;
      let betting = st.betting;
      let opening: OpeningProposal | undefined;
      let playedCard: Card | null = null;

      if (action.type === "playCard") {
        playedCard = action.card;
        const syntheticPlays: Play[] = [
          ...st.currentVazaPlays.map((p) => ({ ...p })),
          { seat: scenario.seat, card: action.card },
        ];
        actionView = { ...view, currentVazaPlays: syntheticPlays };
      } else if (action.type === "raise") {
        if (scenario.pending) {
          // Contraproposta: aceitar o nivel pendente e propor o seguinte.
          betting = acceptRaise(betting, teamOf(scenario.pending.proposerSeat), RULES);
        }
        opening = { proposerSeat: scenario.seat };
      } else if (action.type === "accept") {
        betting = acceptRaise(betting, teamOf(scenario.pending!.proposerSeat), RULES);
      }
      // onzePlay: nada a mudar — rollout joga a mao inteira.

      samples = worlds.length;
      for (const hands of worlds) {
        const worldHands = hands.map((h, s) => {
          if (playedCard !== null && s === scenario.seat) {
            const idx = h.findIndex((c) => cardsEqual(c, playedCard!));
            return h.filter((_, j) => j !== idx);
          }
          return h.slice();
        });
        const outcome = await playoutWorldWithBetting(
          actionView,
          worldHands,
          player,
          betting,
          st.flags,
          st.currentLeader,
          opening,
        );
        const delta =
          outcome.winner === null
            ? 0
            : outcome.winner === st.myTeam
              ? outcome.points
              : -outcome.points;
        counts.set(delta, (counts.get(delta) ?? 0) + 1);
        if (outcome.winner === null) tie++;
        else if (outcome.winner === st.myTeam) win++;
        else loss++;
      }
    }

    const denom = det ? 1 : worlds.length || 1;
    const pointsDist = [...counts.entries()]
      .map(([delta, c]) => ({ delta, p: c / denom }))
      .sort((a, b) => b.delta - a.delta);
    const evPoints = pointsDist.reduce((s, d) => s + d.delta * d.p, 0);
    const pWinMatch = convolveWithTable(pointsDist, scenario, table);

    result.actions.push({
      action,
      label: labelOf(action, scenario, st),
      pWinHand: win / denom,
      pTieHand: tie / denom,
      pLossHand: loss / denom,
      pointsDist,
      evPoints,
      pWinMatch,
      samples,
    });
  }

  result.actions.sort((a, b) => b.pWinMatch - a.pWinMatch || b.evPoints - a.evPoints);
  result.recommended = result.actions[0] ?? null;
  return result;
}
