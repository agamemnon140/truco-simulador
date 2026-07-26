/**
 * Rollout de uma mao ate o fim COM apostas (truco), a partir de um estado
 * parcial, respeitando a informacao imperfeita: cada decisao (jogar, pedir,
 * responder) e tomada apenas com a PlayerView do assento da vez.
 *
 * Espelha a orquestracao de core/hand.ts (laco de vazas + negociacao), mas:
 *  - parte de um estado no MEIO da mao (vazas completas + vaza corrente),
 *    como analysis/rollout.ts;
 *  - recebe o BettingState inicial do cenario (nivel aceito + ultimo aumento);
 *  - opcionalmente comeca com uma proposta de aumento JA na mesa
 *    (openingProposal), para avaliar "pedi truco" / "aumentei" como acao.
 *
 * Devolve o desfecho completo da mao (equipe vencedora + PONTOS), que e o que
 * o conselheiro precisa para a distribuicao de pontos e a convolucao com a
 * tabela de partida.
 */

import {
  BettingState,
  acceptRaise,
  canPropose,
  currentValue,
  forfeitValueOnRun,
  isMaxed,
  nextLevel,
} from "../core/betting.js";
import { decideHand } from "../core/hand.js";
import { cardStrength, manilhaRank } from "../core/ranking.js";
import { Card, Seat, TeamId, cardsEqual } from "../core/types.js";
import { Play, VazaResult, resolveVaza } from "../core/vaza.js";
import { partnerSignalsOf } from "../players/consult.js";
import {
  Player,
  PlayerView,
  Proposal,
  RaiseResponse,
} from "../players/player.js";

/** Desfecho de uma mao jogada ate o fim (com apostas). */
export interface HandOutcome {
  /** Equipe vencedora, ou null se anulada. */
  winner: TeamId | null;
  /** Pontos que a vencedora leva (0 se anulada). */
  points: number;
  reason: "vazas" | "run" | "giveup" | "fold" | "cancelled";
}

/** Flags derivadas do placar (mao de onze) que alteram a conducao da mao. */
export interface BettingFlags {
  /** Sem truco (qualquer mao de onze). */
  noTruco: boolean;
  /** Mao fechada 11x11 (sem sinais de parceiro; bots jogam "as cegas"). */
  blind: boolean;
  /** Valor base efetivo da mao (3 na mao de onze single, senao baseValue). */
  effectiveBase: number;
}

/** Proposta de aumento ja na mesa quando o rollout comeca. */
export interface OpeningProposal {
  proposerSeat: Seat;
}

/** Primeiro assento (em ordem de jogo) apos `seat` cuja equipe difere. */
function firstOpponentAfter(
  seat: Seat,
  team: TeamId,
  teamOfSeat: readonly TeamId[],
): Seat {
  const n = teamOfSeat.length;
  for (let k = 1; k < n; k++) {
    const s = (seat + k) % n;
    if (teamOfSeat[s] !== team) return s;
  }
  throw new Error("Nenhum adversario encontrado (mesa de uma equipe so?).");
}

/**
 * Joga a mao ate o fim a partir do estado parcial em `view`, com `hands`
 * completas (mundo sorteado; MUTADAS — passe copias), usando `player` para
 * todas as decisoes. `leader` e quem abriu a vaza corrente (com a vaza vazia,
 * o proximo a agir). Se `openingProposal` vier, a negociacao comeca ANTES de
 * qualquer carta: o primeiro adversario do proponente responde.
 */
export async function playoutWorldWithBetting(
  view: PlayerView,
  hands: Card[][],
  player: Player,
  betting: BettingState,
  flags: BettingFlags,
  leader: Seat,
  openingProposal?: OpeningProposal,
): Promise<HandOutcome> {
  const rules = view.rules;
  const n = rules.numPlayers;
  const vira = view.vira;
  const manilha = manilhaRank(vira, rules);
  const teamOfSeat = view.teamOfSeat;

  const completedPlays: Play[][] = view.completedVazaPlays.map((v) => v.slice());
  const completedResults: VazaResult[] = view.completedVazaResults.slice();
  const startVaza = completedPlays.length;

  let bet: BettingState = { ...betting };

  const valueNow = (): number =>
    bet.level < 0 ? flags.effectiveBase : currentValue(bet, rules);

  /** Parceiro de equipe (primeiro assento do mesmo time != seat); -1 se nenhum. */
  const partnerSeat = (seat: Seat): Seat => {
    for (let k = 1; k < n; k++) {
      const s = (seat + k) % n;
      if (teamOfSeat[s] === teamOfSeat[seat]) return s;
    }
    return -1;
  };

  const buildView = (seat: Seat, currentVazaPlays: Play[]): PlayerView => {
    let partnerSignals: PlayerView["partnerSignals"];
    const pSeat = partnerSeat(seat);
    if (!flags.blind && pSeat >= 0) {
      let oppBest = -1;
      for (const p of currentVazaPlays) {
        if (teamOfSeat[p.seat] !== teamOfSeat[seat]) {
          const s = cardStrength(p.card, vira, rules);
          if (s > oppBest) oppBest = s;
        }
      }
      partnerSignals = partnerSignalsOf(hands[pSeat]!, vira, rules, oppBest);
    }
    return {
      seat,
      team: teamOfSeat[seat]!,
      hand: hands[seat]!,
      vira,
      manilha,
      rules,
      scores: view.scores,
      teamOfSeat,
      completedVazaPlays: completedPlays,
      completedVazaResults: completedResults,
      currentVazaPlays,
      handValue: valueNow(),
      blind: flags.blind,
      partnerSignals,
    };
  };

  /**
   * Negociacao iniciada por `starter` (que pediu aumento). Retorna o vencedor
   * por desistencia (e seus pontos) ou null se aceito/seguir jogando.
   */
  const negotiate = async (
    starter: Seat,
    currentVazaPlays: Play[],
  ): Promise<HandOutcome | null> => {
    let proposer: Seat = starter;
    for (;;) {
      const lvl = nextLevel(bet, rules);
      if (!lvl) return null; // ja no maximo: nada a propor
      const proposingTeam = teamOfSeat[proposer]!;
      const proposal: Proposal = {
        proposer,
        proposingTeam,
        level: lvl.index,
        name: lvl.name,
        value: lvl.value,
        forfeitValue:
          bet.level < 0 ? flags.effectiveBase : forfeitValueOnRun(bet, rules),
      };

      const responderSeat = firstOpponentAfter(proposer, proposingTeam, teamOfSeat);
      const canCounter = lvl.index < rules.bettingLevels.length - 1;
      const response: RaiseResponse = await player.respondToRaise(
        buildView(responderSeat, currentVazaPlays),
        proposal,
        canCounter,
      );

      if (response === "run") {
        return {
          winner: proposingTeam,
          points: proposal.forfeitValue,
          reason: "run",
        };
      }

      // Tanto aceitar quanto aumentar fixam o nivel proposto como aceito.
      bet = acceptRaise(bet, proposingTeam, rules);

      if (response === "accept" || isMaxed(bet, rules) || !canCounter) {
        return null;
      }
      proposer = responderSeat;
    }
  };

  // Proposta ja na mesa antes de qualquer carta (acao "pedi/aumentei").
  if (openingProposal) {
    const initialPlays: Play[] =
      view.currentVazaPlays.length > 0 ? view.currentVazaPlays.map((p) => ({ ...p })) : [];
    const outcome = await negotiate(openingProposal.proposerSeat, initialPlays);
    if (outcome) return outcome;
  }

  for (let v = startVaza; v < rules.cardsPerPlayer; v++) {
    const plays: Play[] =
      v === startVaza ? view.currentVazaPlays.map((p) => ({ ...p })) : [];

    for (let k = plays.length; k < n; k++) {
      const seat = (leader + k) % n;
      const team = teamOfSeat[seat]!;

      for (;;) {
        const allowRaise = !flags.noTruco && canPropose(bet, team, rules);
        const action = await player.chooseAction(buildView(seat, plays), allowRaise);

        if (action.type === "raise") {
          if (!allowRaise) continue; // pedido invalido: ignora
          const outcome = await negotiate(seat, plays);
          if (outcome) return outcome;
          continue; // aumento aceito: o mesmo assento joga a carta
        }

        if (action.type === "fold") {
          const oppSeat = firstOpponentAfter(seat, team, teamOfSeat);
          return {
            winner: teamOfSeat[oppSeat]!,
            points: valueNow(),
            reason: "giveup",
          };
        }

        const hand = hands[seat]!;
        let idx = hand.findIndex((c) => cardsEqual(c, action.card));
        if (idx < 0) idx = 0; // defensivo: joga a 1a carta se a escolha for invalida
        const card = hand[idx]!;
        hand.splice(idx, 1);
        plays.push({ seat, card });
        break;
      }
    }

    const result = resolveVaza(plays, vira, teamOfSeat, rules);
    completedResults.push(result);
    completedPlays.push(plays);

    const decision = decideHand(completedResults, rules);
    if (decision === "cancel") return { winner: null, points: 0, reason: "cancelled" };
    if (decision !== "continue") {
      return { winner: decision, points: valueNow(), reason: "vazas" };
    }
    if (result.winningSeat !== null) leader = result.winningSeat;
  }

  return { winner: null, points: 0, reason: "cancelled" };
}
