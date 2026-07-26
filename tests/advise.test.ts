/**
 * Testes do conselheiro (src/analysis/advise.ts): enumeracao de acoes,
 * validacoes, convolucao com a tabela de partida e determinismo.
 */

import { describe, expect, it } from "vitest";
import { Card, Rank, Suit } from "../src/core/types.js";
import {
  AdviseScenario,
  MatchTable,
  adviseScenario,
  convolveWithTable,
} from "../src/analysis/advise.js";

const C = (rank: Rank, suit: Suit): Card => ({ rank, suit });

/** Tabela stub: registra consultas e devolve um valor fixo. */
function stubTable(value = 0.5): MatchTable & { calls: [number, number, boolean][] } {
  const calls: [number, number, boolean][] = [];
  return {
    calls,
    pWin(my, opp, mao) {
      calls.push([my, opp, mao]);
      return value;
    },
  };
}

/** Cenario basico: heroi (assento 0) e a mao, abertura, 0x0, sem truco. */
function baseScenario(over: Partial<AdviseScenario> = {}): AdviseScenario {
  return {
    seat: 0,
    maoSeat: 0,
    vira: C(Rank.Quatro, Suit.Ouros), // manilha = 5
    hand: [C(Rank.Cinco, Suit.Paus), C(Rank.Tres, Suit.Copas), C(Rank.Sete, Suit.Espadas)],
    completedVazas: [],
    currentVaza: [],
    myScore: 0,
    oppScore: 0,
    acceptedLevel: -1,
    lastRaiserTeam: null,
    ...over,
  };
}

// Rollouts rapidos para testes (politica barata, poucas amostras).
const FAST = { samples: 40, seed: 3, policy: "inocente" as const };

describe("convolveWithTable", () => {
  it("mistura desfechos terminais e consulta a tabela com a mao rotacionada", () => {
    const table = stubTable(0.4);
    // 10x11, heroi assento 0, mao era assento 0 -> proxima mao: assento 1 (equipe deles).
    const p = convolveWithTable(
      [
        { delta: 3, p: 0.5 },   // 13 >= 12 -> vitoria certa
        { delta: -1, p: 0.3 },  // eles chegam a 12 -> derrota certa
        { delta: 0, p: 0.2 },   // anulada -> tabela
      ],
      { myScore: 10, oppScore: 11, maoSeat: 0, seat: 0 },
      table,
    );
    expect(p).toBeCloseTo(0.5 * 1 + 0.3 * 0 + 0.2 * 0.4, 10);
    expect(table.calls).toEqual([[10, 11, false]]);
  });

  it("proxima mao da MINHA equipe quando a rotacao cai nela", () => {
    const table = stubTable(0.7);
    // maoSeat 1 -> proxima mao assento 2 (equipe do heroi 0).
    convolveWithTable(
      [{ delta: 1, p: 1 }],
      { myScore: 0, oppScore: 0, maoSeat: 1, seat: 0 },
      table,
    );
    expect(table.calls).toEqual([[1, 0, true]]);
  });
});

describe("adviseScenario — enumeracao de acoes", () => {
  it("vez de jogar: uma acao por forca distinta + pedir truco", async () => {
    const res = await adviseScenario(baseScenario(), stubTable(), FAST);
    expect(res.mode).toBe("play");
    const labels = res.actions.map((a) => a.label);
    expect(labels).toHaveLength(4); // 3 cartas distintas + truco
    expect(labels.some((l) => l.startsWith("Pedir Truco"))).toBe(true);
    expect(res.recommended).not.toBeNull();
  });

  it("sem pedir de novo: minha equipe fez o ultimo aumento aceito", async () => {
    const res = await adviseScenario(
      baseScenario({ acceptedLevel: 0, lastRaiserTeam: 0 }),
      stubTable(),
      FAST,
    );
    expect(res.actions.every((a) => a.action.type === "playCard")).toBe(true);
    expect(res.handValue).toBe(3);
  });

  it("proposta pendente: aceitar, correr e aumentar", async () => {
    const res = await adviseScenario(
      baseScenario({ maoSeat: 3, pending: { proposerSeat: 3 } }),
      stubTable(),
      FAST,
    );
    expect(res.mode).toBe("pending");
    const types = res.actions.map((a) => a.action.type).sort();
    expect(types).toEqual(["accept", "raise", "run"]);
    const run = res.actions.find((a) => a.action.type === "run")!;
    expect(run.pointsDist).toEqual([{ delta: -1, p: 1 }]);
  });

  it("proposta de Doze: sem contraproposta possivel", async () => {
    const res = await adviseScenario(
      baseScenario({
        maoSeat: 3,
        acceptedLevel: 2,
        lastRaiserTeam: 0,
        pending: { proposerSeat: 3 },
      }),
      stubTable(),
      FAST,
    );
    const types = res.actions.map((a) => a.action.type).sort();
    expect(types).toEqual(["accept", "run"]);
    const run = res.actions.find((a) => a.action.type === "run")!;
    expect(run.pointsDist).toEqual([{ delta: -9, p: 1 }]); // entrega o Nove estabelecido
  });

  it("mao de onze minha: exige a mao do parceiro", async () => {
    await expect(
      adviseScenario(baseScenario({ myScore: 11 }), stubTable(), FAST),
    ).rejects.toThrow(/mao do parceiro/i);
  });

  it("mao de onze minha, heroi abre: correr + cartas", async () => {
    const res = await adviseScenario(
      baseScenario({
        myScore: 11,
        oppScore: 5,
        partnerHand: [C(Rank.Dois, Suit.Ouros), C(Rank.Dama, Suit.Paus), C(Rank.Seis, Suit.Ouros)],
      }),
      stubTable(),
      FAST,
    );
    expect(res.mode).toBe("maoDeOnze");
    expect(res.handValue).toBe(3);
    const types = res.actions.map((a) => a.action.type);
    expect(types).toContain("onzeFold");
    expect(types).toContain("playCard");
    expect(types).not.toContain("raise"); // sem truco na mao de onze
    const fold = res.actions.find((a) => a.action.type === "onzeFold")!;
    expect(fold.pointsDist).toEqual([{ delta: -1, p: 1 }]);
  });

  it("mao de onze minha, outro assento abre: correr + jogar", async () => {
    const res = await adviseScenario(
      baseScenario({
        maoSeat: 1,
        myScore: 11,
        oppScore: 5,
        partnerHand: [C(Rank.Dois, Suit.Ouros), C(Rank.Dama, Suit.Paus), C(Rank.Seis, Suit.Ouros)],
      }),
      stubTable(),
      FAST,
    );
    const types = res.actions.map((a) => a.action.type).sort();
    expect(types).toEqual(["onzeFold", "onzePlay"]);
  });

  it("11x11: mao cega, nada a aconselhar", async () => {
    const res = await adviseScenario(
      baseScenario({ myScore: 11, oppScore: 11 }),
      stubTable(),
      FAST,
    );
    expect(res.mode).toBe("blind");
    expect(res.actions).toHaveLength(0);
    expect(res.recommended).toBeNull();
  });
});

describe("adviseScenario — validacoes", () => {
  it("rejeita proposta pendente da propria equipe", async () => {
    await expect(
      adviseScenario(
        baseScenario({ maoSeat: 2, pending: { proposerSeat: 2 } }),
        stubTable(),
        FAST,
      ),
    ).rejects.toThrow(/equipe adversaria/i);
  });

  it("rejeita pendente de quem fez o ultimo aumento aceito", async () => {
    await expect(
      adviseScenario(
        baseScenario({
          maoSeat: 3,
          acceptedLevel: 0,
          lastRaiserTeam: 1,
          pending: { proposerSeat: 3 },
        }),
        stubTable(),
        FAST,
      ),
    ).rejects.toThrow(/nao pode propor de novo/i);
  });

  it("rejeita truco em mao de onze", async () => {
    await expect(
      adviseScenario(
        baseScenario({ myScore: 11, acceptedLevel: 0, lastRaiserTeam: 1 }),
        stubTable(),
        FAST,
      ),
    ).rejects.toThrow(/mao de onze/i);
  });

  it("rejeita quando nao e a vez do heroi", async () => {
    await expect(
      adviseScenario(baseScenario({ maoSeat: 1 }), stubTable(), FAST),
    ).rejects.toThrow(/nao e a sua vez/i);
  });

  it("rejeita carta do parceiro repetida no cenario", async () => {
    await expect(
      adviseScenario(
        baseScenario({
          myScore: 11,
          partnerHand: [C(Rank.Tres, Suit.Copas), C(Rank.Dama, Suit.Paus), C(Rank.Seis, Suit.Ouros)],
        }),
        stubTable(),
        FAST,
      ),
    ).rejects.toThrow(/repetida/i);
  });

  it("rejeita placar invalido", async () => {
    await expect(
      adviseScenario(baseScenario({ myScore: 12 }), stubTable(), FAST),
    ).rejects.toThrow(/placar/i);
  });
});

describe("adviseScenario — estimativas", () => {
  it("deterministico: mesmo cenario + semente => mesmos numeros", async () => {
    const a = await adviseScenario(baseScenario(), stubTable(), FAST);
    const b = await adviseScenario(baseScenario(), stubTable(), FAST);
    expect(b.actions.map((x) => [x.label, x.pWinHand, x.pWinMatch])).toEqual(
      a.actions.map((x) => [x.label, x.pWinHand, x.pWinMatch]),
    );
  });

  it("probabilidades consistentes: win+tie+loss = 1 e dist soma 1", async () => {
    const res = await adviseScenario(baseScenario(), stubTable(), FAST);
    for (const a of res.actions) {
      expect(a.pWinHand + a.pTieHand + a.pLossHand).toBeCloseTo(1, 10);
      expect(a.pointsDist.reduce((s, d) => s + d.p, 0)).toBeCloseTo(1, 10);
    }
  });

  it("zap + copas + 3: pedir truco domina e a mao quase nunca perde", async () => {
    const forte = baseScenario({
      hand: [C(Rank.Cinco, Suit.Paus), C(Rank.Cinco, Suit.Copas), C(Rank.Tres, Suit.Espadas)],
    });
    const res = await adviseScenario(forte, stubTable(), {
      samples: 200,
      seed: 5,
      policy: "inocente",
    });
    const truco = res.actions.find((a) => a.action.type === "raise")!;
    expect(truco.pWinHand).toBeGreaterThan(0.95);
    expect(truco.evPoints).toBeGreaterThan(1.5);
  });
});
