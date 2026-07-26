/**
 * Gera a TABELA DE PARTIDA: P(equipe vencer o jogo | placar proprio, placar
 * adversario, quem abre a proxima mao), assumindo que TODOS jogam com a
 * politica mais forte (melhorada_5).
 *
 * Metodo:
 *  1. Para cada estado (a, b, mao) com a,b em 0..pointsToWin-1, simula N maos
 *     completas (core/hand.ts, com truco, mao de onze etc.) com os placares
 *     REAIS — os bots leem o placar e a mao de onze emerge naturalmente — e
 *     estima a distribuicao de desfechos (equipe vencedora + pontos).
 *  2. Resolve o jogo de tras para frente: pontos so crescem, entao os estados
 *     sao processados por total (a+b) decrescente. Maos ANULADAS mantem o
 *     placar e so trocam quem e a mao — o par acoplado (a,b,0)<->(a,b,1) e
 *     resolvido em forma fechada:  V_m = K_m + c_m * V_{1-m}.
 *
 * Saida: src/analysis/matchTable.json (comitado, entra no bundle da web).
 *
 * Uso: npm run matchtable [-- <amostrasPorEstado>]   (default 1000)
 */

import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { playHand } from "../core/hand.js";
import { RuleSet, TRUCO_PAULISTA } from "../core/rules.js";
import { Seat, TeamId } from "../core/types.js";
import { seededRng } from "../training/rng.js";
import { PolicyId, makePolicyPlayer } from "./rollout.js";

const RULES: RuleSet = TRUCO_PAULISTA;
const POLICY: PolicyId = "melhorada_5";
const TEAM_OF_SEAT: readonly TeamId[] = [0, 1, 0, 1];
const SEED_BASE = 20260726;

interface OutcomeDist {
  /** P(anulada) — placar nao muda, mao rotaciona. */
  cancel: number;
  /** Distribuicao dos desfechos com pontos: delta > 0 a favor da equipe 0. */
  deltas: { delta: number; p: number }[];
}

/** Distribuicao de desfechos de UMA mao no estado (a, b, maoTeam). */
async function handDistribution(
  a: number,
  b: number,
  maoTeam: TeamId,
  samples: number,
  seedBase: number,
): Promise<OutcomeDist> {
  const player = makePolicyPlayer(POLICY, seededRng(seedBase + 999));
  const players = [player, player, player, player];
  const firstSeat: Seat = maoTeam === 0 ? 0 : 1;
  const counts = new Map<number, number>();
  let cancel = 0;

  for (let i = 0; i < samples; i++) {
    const rng = seededRng(seedBase + i);
    const result = await playHand({
      rules: RULES,
      players,
      teamOfSeat: TEAM_OF_SEAT,
      scores: [a, b],
      firstSeat,
      rng,
    });
    if (result.winningTeam === null) {
      cancel++;
    } else {
      const delta = result.winningTeam === 0 ? result.points : -result.points;
      counts.set(delta, (counts.get(delta) ?? 0) + 1);
    }
  }
  return {
    cancel: cancel / samples,
    deltas: [...counts.entries()].map(([delta, c]) => ({ delta, p: c / samples })),
  };
}

async function main(): Promise<void> {
  const samples = Math.max(50, parseInt(process.argv[2] ?? "1000", 10) || 1000);
  const P = RULES.pointsToWin;
  const t0 = Date.now();
  console.log(
    `Gerando tabela de partida: ${P}x${P}x2 estados, ${samples} maos/estado, politica ${POLICY}...`,
  );

  // V[a][b][m] = P(equipe 0 vencer | placar a x b, equipe m e a mao).
  const V: number[][][] = Array.from({ length: P }, () =>
    Array.from({ length: P }, () => [0, 0]),
  );

  /** Valor de um desfecho com pontos a partir de (a,b,m): estado seguinte ja resolvido. */
  const valueAfter = (a: number, b: number, m: TeamId, delta: number): number => {
    const na = a + Math.max(0, delta);
    const nb = b + Math.max(0, -delta);
    if (na >= P) return 1;
    if (nb >= P) return 0;
    return V[na]![nb]![1 - m]!;
  };

  // Pares por total decrescente (pontos so crescem; anulada resolvida no par).
  const pairs: [number, number][] = [];
  for (let a = 0; a < P; a++) for (let b = 0; b < P; b++) pairs.push([a, b]);
  pairs.sort(([a1, b1], [a2, b2]) => a2 + b2 - (a1 + b1));

  let done = 0;
  for (const [a, b] of pairs) {
    const seed0 = SEED_BASE + (a * P + b) * 2 * samples;
    const d0 = await handDistribution(a, b, 0, samples, seed0);
    const d1 = await handDistribution(a, b, 1, samples, seed0 + samples);

    const K0 = d0.deltas.reduce((s, { delta, p }) => s + p * valueAfter(a, b, 0, delta), 0);
    const K1 = d1.deltas.reduce((s, { delta, p }) => s + p * valueAfter(a, b, 1, delta), 0);
    const c0 = d0.cancel;
    const c1 = d1.cancel;
    const denom = 1 - c0 * c1 || 1;
    V[a]![b]![0] = (K0 + c0 * K1) / denom;
    V[a]![b]![1] = (K1 + c1 * K0) / denom;

    done++;
    if (done % 12 === 0 || done === pairs.length) {
      const secs = ((Date.now() - t0) / 1000).toFixed(0);
      console.log(`  ${done}/${pairs.length} pares (${secs}s) — ultimo: ${a}x${b} -> ` +
        `${V[a]![b]![0]!.toFixed(3)} / ${V[a]![b]![1]!.toFixed(3)}`);
    }
  }

  const out = {
    policy: POLICY,
    samplesPerState: samples,
    seedBase: SEED_BASE,
    pointsToWin: P,
    /** pWinTeam0[a][b][m]: P(equipe 0 vencer | placar a x b, equipe m e a mao). */
    pWinTeam0: V,
  };
  const here = dirname(fileURLToPath(import.meta.url));
  const path = resolve(here, "matchTable.json");
  writeFileSync(path, JSON.stringify(out));
  console.log(`OK: ${path} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  // Sanidade rapida.
  console.log(`  P(0x0, mao)   = ${V[0]![0]![0]!.toFixed(3)} (esperado ~0.5)`);
  console.log(`  P(11x0, mao)  = ${V[11]![0]![0]!.toFixed(3)} (esperado alto)`);
  console.log(`  P(0x11, mao)  = ${V[0]![11]![0]!.toFixed(3)} (esperado baixo)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
