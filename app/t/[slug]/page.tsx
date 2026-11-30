import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { SharedTournamentView } from '@/components/share/SharedTournamentView';
import { getSharedTournament } from '@/lib/share/server';
import { sharePath } from '@/lib/share/slug';
import { summarizeTournament } from '@/lib/share/summary';

// A revoked link must stop working at once: render on every request, never cache
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ slug: string }> };

// Unguessable links are for the people they're sent to, not search engines
const robots = { index: false, follow: false } as const;

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const tournament = await getSharedTournament(slug);
  if (!tournament) return { title: 'Tournament not found', robots };
  const summary = summarizeTournament(tournament);
  return {
    title: summary.name,
    description: summary.description,
    robots,
    alternates: { canonical: sharePath(slug) },
    openGraph: {
      type: 'website',
      siteName: 'Bracket Magic',
      title: summary.name,
      description: summary.description,
      url: sharePath(slug),
    },
    twitter: { card: 'summary_large_image', title: summary.name, description: summary.description },
  };
}

/** Public read-only bracket for a share link (BM-9). No sign-in; 404 when the link is revoked or unknown. */
export default async function SharedTournamentPage({ params }: Props) {
  const { slug } = await params;
  const tournament = await getSharedTournament(slug);
  if (!tournament) notFound();
  return <SharedTournamentView tournament={tournament} />;
}
