/**
 * Demonstracao do CONSELHEIRO (npm run advise): tres cenarios de sanidade.
 *  1. Mao fortissima (duas manilhas) na abertura -> deve valer a pena trucar.
 *  2. Truco pendente com mao fraca perdendo por 8x10 -> correr costuma ser melhor.
 *  3. Mao de onze (11x8) com dupla mediana -> jogar ou correr?
 */

import { Rank, Suit, Card, cardToString } from "../core/types.js";
import { ActionEval, AdviseScenario, adviseScenario } from "./advise.js";
import { loadMatchTable } from "./matchTable.js";

const c = (rank: Rank, suit: Suit): Card => ({ rank, suit });
const pct = (x: number): string => `${(100 * x).toFixed(1)}%`;

function show(title: string, actions: ActionEval[]): void {
  console.log(`\n=== ${title} ===`);
  for (const a of actions) {
    console.log(
      `  ${a.label.padEnd(30)} P(jogo)=${pct(a.pWinMatch)}  P(mao)=${pct(a.pWinHand)}  ` +
        `EVpts=${a.evPoints >= 0 ? "+" : ""}${a.evPoints.toFixed(2)}`,
    );
  }
}

async function main(): Promise<void> {
  const table = loadMatchTable();
  const opts = { samples: 800, seed: 7 };

  // 1. Abertura com zap + copas e um 3: 0x0, sem truco, heroi e a mao.
  const forte: AdviseScenario = {
    seat: 0,
    maoSeat: 0,
    vira: c(Rank.Quatro, Suit.Ouros), // manilha = 5
    hand: [c(Rank.Cinco, Suit.Paus), c(Rank.Cinco, Suit.Copas), c(Rank.Tres, Suit.Espadas)],
    completedVazas: [],
    currentVaza: [],
    myScore: 0,
    oppScore: 0,
    acceptedLevel: -1,
    lastRaiserTeam: null,
  };
  const r1 = await adviseScenario(forte, table, opts);
  show(`Mao forte na abertura (manilha=${r1.manilha})`, r1.actions);
  console.log(`  -> recomendado: ${r1.recommended!.label}`);

  // 2. Truco pendente: assento 3 (a mao, ainda sem jogar) pediu truco e o
  //    heroi responde, com mao fraca, perdendo 8x10.
  const pendente: AdviseScenario = {
    seat: 0,
    maoSeat: 3,
    vira: c(Rank.Quatro, Suit.Ouros),
    hand: [c(Rank.Quatro, Suit.Copas), c(Rank.Seis, Suit.Copas), c(Rank.Sete, Suit.Espadas)],
    completedVazas: [],
    currentVaza: [],
    myScore: 8,
    oppScore: 10,
    acceptedLevel: -1,
    lastRaiserTeam: null,
    pending: { proposerSeat: 3 },
  };
  const r2 = await adviseScenario(pendente, table, opts);
  show("Truco pendente, mao fraca, perdendo 8x10", r2.actions);
  console.log(`  -> recomendado: ${r2.recommended!.label}`);

  // 3. Mao de onze (11x8): dupla com uma manilha entre as seis cartas.
  const onze: AdviseScenario = {
    seat: 0,
    maoSeat: 1,
    vira: c(Rank.Quatro, Suit.Ouros),
    hand: [c(Rank.Cinco, Suit.Espadas), c(Rank.Rei, Suit.Copas), c(Rank.Sete, Suit.Ouros)],
    completedVazas: [],
    currentVaza: [],
    myScore: 11,
    oppScore: 8,
    acceptedLevel: -1,
    lastRaiserTeam: null,
    partnerHand: [c(Rank.Tres, Suit.Ouros), c(Rank.Dama, Suit.Paus), c(Rank.Seis, Suit.Espadas)],
  };
  const r3 = await adviseScenario(onze, table, opts);
  show("Mao de onze (11x8), manilha + tres na dupla", r3.actions);
  console.log(`  -> recomendado: ${r3.recommended!.label}`);
  console.log(
    `\n(cartas da dupla: ${onze.hand.concat(onze.partnerHand!).map(cardToString).join(" ")})`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
