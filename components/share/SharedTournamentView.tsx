'use client';

import Link from 'next/link';
import type { Tournament } from '@/types/tournament';
import { BracketTree } from '@/components/bracket/BracketTree';
import { summarizeTournament } from '@/lib/share/summary';
import { cn } from '@/lib/utils';

/**
 * Read-only tournament for /t/[slug] (BM-9): the same bracket components as the
 * tournament page with no click handlers, so there's no score entry, override or
 * advance control.
 */
export function SharedTournamentView({ tournament }: { tournament: Tournament }) {
  const summary = summarizeTournament(tournament);

  return (
    <div className="min-h-screen bg-[var(--bg-dark)]">
      <main className="mx-auto max-w-7xl px-4 py-8" data-testid="shared-tournament">
        <p className="mb-2 text-xs uppercase tracking-wider text-[var(--text-muted)]">Shared bracket · read-only</p>
        <h1 className="heading text-3xl font-bold text-[var(--text-primary)] md:text-4xl">{tournament.name}</h1>
        <div className="mt-2 flex flex-wrap items-center gap-3 text-[var(--text-secondary)]">
          <span
            className={cn(
              'rounded px-2 py-0.5 text-xs font-bold uppercase',
              tournament.status === 'active' && 'bg-[var(--neon-green)]/20 text-[var(--neon-green)]',
              tournament.status === 'completed' && 'bg-[var(--neon-gold)]/20 text-[var(--neon-gold)]',
              tournament.status === 'draft' && 'bg-[var(--text-muted)]/20 text-[var(--text-muted)]'
            )}
          >
            {summary.status}
          </span>
          <span className="rounded border border-[var(--border-dim)] bg-[var(--bg-card)] px-2 py-0.5 text-sm">
            {summary.format}
          </span>
          <span className="text-sm">{summary.players} players</span>
        </div>

        {summary.champion ? (
          <div
            data-testid="shared-champion"
            className="mt-6 flex items-center gap-3 rounded-xl border border-[var(--neon-gold)]/40 bg-[var(--bg-card)] px-5 py-4"
          >
            <span aria-hidden="true" className="text-3xl">
              🏆
            </span>
            <div>
              <div className="text-xs uppercase tracking-wider text-[var(--text-muted)]">Champion</div>
              <div className="heading text-2xl font-bold text-[var(--neon-gold)]">{summary.champion}</div>
            </div>
          </div>
        ) : null}

        <div className="mt-6">
          {tournament.matches.length > 0 ? (
            <BracketTree
              matches={tournament.matches}
              players={tournament.players}
              format={tournament.format}
              formatConfig={tournament.formatConfig}
              currentSwissRound={tournament.currentSwissRound}
              groupStageComplete={tournament.groupStageComplete}
              swissQualificationComplete={tournament.swissQualificationComplete}
            />
          ) : (
            <div className="rounded-xl border-2 border-dashed border-[var(--border-dim)] bg-[var(--bg-card)] p-8 text-center">
              <p className="mb-4 text-lg text-[var(--text-secondary)]">This tournament hasn&apos;t started yet.</p>
              <ul className="mx-auto flex max-w-xl flex-wrap justify-center gap-2" aria-label="Players">
                {tournament.players.map((player) => (
                  <li
                    key={player.id}
                    className="rounded border border-[var(--border-dim)] px-2 py-1 text-sm text-[var(--text-primary)]"
                  >
                    {player.name}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <p className="mt-8 text-center text-sm text-[var(--text-muted)]">
          Made with Bracket Magic.{' '}
          <Link href="/tournament/new" className="text-[var(--neon-cyan)] hover:underline">
            Create your own bracket
          </Link>
        </p>
      </main>
    </div>
  );
}
