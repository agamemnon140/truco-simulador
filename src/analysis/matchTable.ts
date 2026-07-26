/**
 * Loader da tabela de partida pre-computada (ver ./buildMatchTable.ts).
 *
 * A tabela guarda P(equipe 0 vencer | placar a x b, equipe m e a mao) sob
 * melhorada_5 em todos os assentos. Como as equipes sao simetricas (mesmos
 * bots), a consulta do heroi so precisa trocar a perspectiva: a MINHA equipe
 * faz o papel da equipe 0.
 *
 * Browser-safe: importa o JSON estaticamente (sem fs), como os genomas.
 */

import type { MatchTable } from "./advise.js";
import tableJson from "./matchTable.json";

export interface MatchTableData {
  policy: string;
  samplesPerState: number;
  seedBase: number;
  pointsToWin: number;
  pWinTeam0: number[][][];
}

export const MATCH_TABLE_DATA: MatchTableData = tableJson as MatchTableData;

/** Tabela pronta para o conselheiro (perspectiva: minha equipe = equipe 0). */
export function loadMatchTable(data: MatchTableData = MATCH_TABLE_DATA): MatchTable {
  const P = data.pointsToWin;
  return {
    pWin(myScore: number, oppScore: number, myTeamIsMao: boolean): number {
      if (myScore >= P) return 1;
      if (oppScore >= P) return 0;
      const row = data.pWinTeam0[myScore]?.[oppScore];
      if (!row) {
        throw new Error(`Tabela de partida sem o estado ${myScore}x${oppScore}.`);
      }
      return row[myTeamIsMao ? 0 : 1]!;
    },
  };
}
