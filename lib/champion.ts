import type { Player, Tournament } from '@/types/tournament';
import { getDoubleEliminationFinalMatch, getSingleEliminationFinalMatch } from '@/lib/bracket';

/**
 * Tournament winner rules, shared by the winner celebration and the share page / OG
 * image (BM-9). Plain module (no 'use client') so server code can call it.
 */
export function getFinalEliminationMatch(tournament: Tournament) {
  const { format, formatConfig, matches } = tournament;
  if (format === 'double-elimination') {
    return getDoubleEliminationFinalMatch(matches);
  }
  if (format === 'group-knockout') {
    const isDoubleElim =
      formatConfig?.knockoutFormat === 'double-elimination' ||
      matches.some((m) => m.bracket === 'grand-finals');
    return isDoubleElim
      ? getDoubleEliminationFinalMatch(matches)
      : getSingleEliminationFinalMatch(matches);
  }
  if (format === 'single-elimination') {
    return getSingleEliminationFinalMatch(matches);
  }
  return null;
}

/** The winner by format; round robin and fixed-round Swiss go to the most wins. */
export function getTournamentWinner(tournament: Tournament): Player | null {
  const { format, matches, players } = tournament;

  if (format === 'double-elimination' || format === 'single-elimination' || format === 'group-knockout') {
    const finalMatch = getFinalEliminationMatch(tournament);
    return finalMatch ? players.find(p => p.id === finalMatch.winnerId) || null : null;
  }

  if (format === 'round-robin' || format === 'swiss') {
    if (format === 'swiss' && tournament.swissQualificationComplete) {
      const finalMatch = getSingleEliminationFinalMatch(matches);
      if (finalMatch) {
        return players.find(p => p.id === finalMatch.winnerId) || null;
      }
    }
    // Winner is the player with most wins
    const playerWins = new Map<string, number>();
    players.forEach(p => playerWins.set(p.id, 0));

    matches.forEach(match => {
      if (match.winnerId) {
        playerWins.set(match.winnerId, (playerWins.get(match.winnerId) || 0) + 1);
      }
    });

    let maxWins = 0;
    let winnerId = '';
    playerWins.forEach((wins, id) => {
      if (wins > maxWins) {
        maxWins = wins;
        winnerId = id;
      }
    });

    return players.find(p => p.id === winnerId) || null;
  }

  return null;
}
