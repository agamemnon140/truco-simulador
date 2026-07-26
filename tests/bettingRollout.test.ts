/**
 * Testes do rollout com apostas (src/analysis/bettingRollout.ts).
 */

import { describe, expect, it } from "vitest";
import { manilhaRank } from "../src/core/ranking.js";
import { RuleSet, TRUCO_PAULISTA } from "../src/core/rules.js";
import { Card, Rank, Seat, Suit, TeamId } from "../src/core/types.js";
import {
  Action,
  MaoDeOnzeDecision,
  Player,
  PlayerView,
  RaiseResponse,
} from "../src/players/player.js";
import {
  BettingFlags,
  playoutWorldWithBetting,
} from "../src/analysis/bettingRollout.js";

const C = (rank: Rank, suit: Suit): Card => ({ rank, suit });
const RULES: RuleSet = TRUCO_PAULISTA;
const TEAMS: TeamId[] = [0, 1, 0, 1];

/** Jogador roteirizado: joga sempre a 1a carta; aposta conforme o roteiro. */
class ScriptPlayer implements Player {
  readonly name = "Script";
  constructor(
    /** Pede aumento na 1a oportunidade em que for permitido. */
    private readonly raiseWhenAllowed: boolean,
    /** Resposta a propostas ("raise" vira "accept" quando nao pode contrapropor). */
    private readonly response: RaiseResponse,
  ) {}
  private raised = false;

  async chooseAction(view: PlayerView, canRaise: boolean): Promise<Action> {
    if (this.raiseWhenAllowed && canRaise && !this.raised) {
      this.raised = true;
      return { type: "raise" };
    }
    return { type: "play", card: view.hand[0]! };
  }
  async respondToRaise(
    _view: PlayerView,
    _proposal: unknown,
    canCounter: boolean,
  ): Promise<RaiseResponse> {
    if (this.response === "raise" && !canCounter) return "accept";
    return this.response;
  }
  async decideMaoDeOnze(): Promise<MaoDeOnzeDecision> {
    return "play";
  }
}

/** Mundo deterministico: equipe 0 (assentos 0+2) ganha todas as vazas. */
function fixedWorld(): { view: PlayerView; hands: Card[][] } {
  const vira = C(Rank.Quatro, Suit.Ouros); // manilha = 5
  const hands: Card[][] = [
    [C(Rank.Tres, Suit.Paus), C(Rank.Tres, Suit.Copas), C(Rank.Tres, Suit.Espadas)],
    [C(Rank.Quatro, Suit.Paus), C(Rank.Quatro, Suit.Copas), C(Rank.Quatro, Suit.Espadas)],
    [C(Rank.Seis, Suit.Paus), C(Rank.Seis, Suit.Copas), C(Rank.Seis, Suit.Espadas)],
    [C(Rank.Sete, Suit.Paus), C(Rank.Sete, Suit.Copas), C(Rank.Sete, Suit.Espadas)],
  ];
  const view: PlayerView = {
    seat: 0,
    team: 0,
    hand: hands[0]!,
    vira,
    manilha: manilhaRank(vira, RULES),
    rules: RULES,
    scores: [0, 0],
    teamOfSeat: TEAMS,
    completedVazaPlays: [],
    completedVazaResults: [],
    currentVazaPlays: [],
    handValue: RULES.baseValue,
    blind: false,
  };
  return { view, hands };
}

const NORMAL: BettingFlags = { noTruco: false, blind: false, effectiveBase: 1 };

const copy = (hands: Card[][]): Card[][] => hands.map((h) => h.slice());

describe("playoutWorldWithBetting", () => {
  it("sem apostas: equipe 0 vence por vazas valendo o base", async () => {
    const { view, hands } = fixedWorld();
    const player = new ScriptPlayer(false, "accept");
    const out = await playoutWorldWithBetting(
      view, copy(hands), player, { level: -1, lastRaiser: null }, NORMAL, 0,
    );
    expect(out).toEqual({ winner: 0, points: 1, reason: "vazas" });
  });

  it("nivel ja aceito: vitoria por vazas paga o nivel (Truco = 3)", async () => {
    const { view, hands } = fixedWorld();
    const player = new ScriptPlayer(false, "accept");
    const out = await playoutWorldWithBetting(
      view, copy(hands), player, { level: 0, lastRaiser: 1 }, NORMAL, 0,
    );
    expect(out).toEqual({ winner: 0, points: 3, reason: "vazas" });
  });

  it("proposta na mesa + correr: proponente leva o valor estabelecido", async () => {
    const { view, hands } = fixedWorld();
    const player = new ScriptPlayer(false, "run");
    // Assento 0 pediu truco antes de jogar; assento 1 corre -> equipe 0 leva 1.
    const out = await playoutWorldWithBetting(
      view, copy(hands), player, { level: -1, lastRaiser: null }, NORMAL, 0,
      { proposerSeat: 0 },
    );
    expect(out).toEqual({ winner: 0, points: 1, reason: "run" });
  });

  it("proposta sobre nivel aceito + correr: leva o nivel estabelecido (3)", async () => {
    const { view, hands } = fixedWorld();
    const player = new ScriptPlayer(false, "run");
    const out = await playoutWorldWithBetting(
      view, copy(hands), player, { level: 0, lastRaiser: 1 }, NORMAL, 0,
      { proposerSeat: 0 },
    );
    expect(out).toEqual({ winner: 0, points: 3, reason: "run" });
  });

  it("escalada com contrapropostas ate o Doze: mao vale 12", async () => {
    const { view, hands } = fixedWorld();
    // Todos contrapropoe ate nao poder mais (dai aceitam).
    const player = new ScriptPlayer(false, "raise");
    const out = await playoutWorldWithBetting(
      view, copy(hands), player, { level: -1, lastRaiser: null }, NORMAL, 0,
      { proposerSeat: 0 },
    );
    expect(out).toEqual({ winner: 0, points: 12, reason: "vazas" });
  });

  it("quem fez o ultimo aumento aceito nao pede de novo (sem loop)", async () => {
    const { view, hands } = fixedWorld();
    // Assento 0 quer trucar; equipe 0 ja fez o ultimo aumento aceito -> pedido
    // nunca e permitido e a mao segue valendo 3.
    const player = new ScriptPlayer(true, "accept");
    const out = await playoutWorldWithBetting(
      view, copy(hands), player, { level: 0, lastRaiser: 0 }, NORMAL, 0,
    );
    // Assento 1 (equipe 1) PODE pedir (Seis) e o roteiro aceita -> vale 6.
    expect(out.winner).toBe(0);
    expect(out.points).toBe(6);
  });

  it("mao de onze (noTruco): pedidos ignorados, vale o base efetivo (3)", async () => {
    const { view, hands } = fixedWorld();
    const player = new ScriptPlayer(true, "accept");
    const flags: BettingFlags = { noTruco: true, blind: false, effectiveBase: 3 };
    const out = await playoutWorldWithBetting(
      view, copy(hands), player, { level: -1, lastRaiser: null }, flags, 0,
    );
    expect(out).toEqual({ winner: 0, points: 3, reason: "vazas" });
  });

  it("retoma do meio da mao: vaza corrente parcial e completada", async () => {
    const { view, hands } = fixedWorld();
    // Assento 3 abriu a vaza 1 com 7 de paus; heroi ainda nao jogou.
    const partial: PlayerView = {
      ...view,
      currentVazaPlays: [{ seat: 3, card: C(Rank.Sete, Suit.Paus) }],
    };
    const worldHands = copy(hands);
    worldHands[3] = worldHands[3]!.filter((c) => c.rank !== Rank.Sete || c.suit !== Suit.Paus);
    const player = new ScriptPlayer(false, "accept");
    const out = await playoutWorldWithBetting(
      partial, worldHands, player, { level: -1, lastRaiser: null }, NORMAL, 3,
    );
    expect(out.winner).toBe(0); // os 3 do heroi seguem ganhando tudo
    expect(out.reason).toBe("vazas");
  });
});
