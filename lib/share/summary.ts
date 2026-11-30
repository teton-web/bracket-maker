import type { Tournament, TournamentFormat } from '@/types/tournament';
import { getTournamentWinner } from '@/lib/champion';

export const FORMAT_LABELS: Record<TournamentFormat, string> = {
  'single-elimination': 'Single Elimination',
  'double-elimination': 'Double Elimination',
  'round-robin': 'Round Robin',
  swiss: 'Swiss System',
  'group-knockout': 'Group Stage + Knockout',
};

const STATUS_LABELS: Record<Tournament['status'], string> = {
  draft: 'Not started',
  active: 'In progress',
  completed: 'Completed',
};

export interface TournamentSummary {
  name: string;
  format: string;
  status: string;
  /** Only for a completed tournament */
  champion: string | null;
  players: number;
  matchesPlayed: number;
  matchesTotal: number;
  /** One line for meta descriptions */
  description: string;
}

/** What a shared link shows in its title, description and OG image. */
export function summarizeTournament(tournament: Tournament): TournamentSummary {
  const format = FORMAT_LABELS[tournament.format] ?? tournament.format;
  const status = STATUS_LABELS[tournament.status];
  const champion = tournament.status === 'completed' ? (getTournamentWinner(tournament)?.name ?? null) : null;
  const playable = tournament.matches.filter((match) => !match.isBye);
  const matchesPlayed = playable.filter((match) => match.winnerId !== null).length;
  const players = tournament.players.length;
  const progress =
    tournament.status === 'active' && playable.length > 0 ? `, ${matchesPlayed} of ${playable.length} matches played` : '';
  const description = champion
    ? `${format} tournament with ${players} players. Champion: ${champion}.`
    : `${format} tournament with ${players} players. ${status}${progress}.`;
  return {
    name: tournament.name,
    format,
    status,
    champion,
    players,
    matchesPlayed,
    matchesTotal: playable.length,
    description,
  };
}
