/**
 * Testes da tabela de partida pre-computada (src/analysis/matchTable.ts).
 */

import { describe, expect, it } from "vitest";
import { MATCH_TABLE_DATA, loadMatchTable } from "../src/analysis/matchTable.js";

describe("matchTable", () => {
  const table = loadMatchTable();

  it("estados terminais: >= 12 pontos decide na hora", () => {
    expect(table.pWin(12, 0, true)).toBe(1);
    expect(table.pWin(0, 12, true)).toBe(0);
  });

  it("0x0 e aproximadamente equilibrado", () => {
    expect(table.pWin(0, 0, true)).toBeGreaterThan(0.4);
    expect(table.pWin(0, 0, true)).toBeLessThan(0.6);
  });

  it("11x0 e quase ganho; 0x11 e quase perdido", () => {
    expect(table.pWin(11, 0, true)).toBeGreaterThan(0.8);
    expect(table.pWin(0, 11, true)).toBeLessThan(0.2);
  });

  it("simetria aproximada: P(a,b) ~ 1 - P(b,a) (mesmo lado da mao)", () => {
    for (const [a, b] of [[0, 0], [3, 7], [8, 2], [10, 10], [11, 5]] as const) {
      const direto = table.pWin(a, b, true);
      const invertido = table.pWin(b, a, false);
      expect(Math.abs(direto - (1 - invertido))).toBeLessThan(0.06);
    }
  });

  it("monotonico no proprio placar (com folga estatistica)", () => {
    for (let a = 0; a < 11; a++) {
      const menor = table.pWin(a, 5, true);
      const maior = table.pWin(a + 1, 5, true);
      expect(maior).toBeGreaterThan(menor - 0.03);
    }
  });

  it("metadados coerentes com a geracao comitada", () => {
    expect(MATCH_TABLE_DATA.pointsToWin).toBe(12);
    expect(MATCH_TABLE_DATA.policy).toBe("melhorada_5");
    expect(MATCH_TABLE_DATA.pWinTeam0).toHaveLength(12);
    expect(MATCH_TABLE_DATA.pWinTeam0[0]).toHaveLength(12);
    expect(MATCH_TABLE_DATA.pWinTeam0[0]![0]).toHaveLength(2);
  });
});
