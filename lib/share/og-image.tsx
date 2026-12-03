import { ImageResponse } from 'next/og';
import type { Tournament } from '@/types/tournament';
import { getSharedTournament } from '@/lib/share/server';
import { summarizeTournament } from '@/lib/share/summary';

export const OG_IMAGE_SIZE = { width: 1200, height: 630 };
export const OG_IMAGE_ALT = 'Tournament bracket shared from Bracket Magic';

/**
 * The OG / Twitter card for /t/[slug]: name, format, and status or champion.
 * A revoked, unknown or unreadable link gets a plain 404 with no tournament data.
 * Not cached, so revoking a link takes effect immediately.
 */
export async function renderShareImage(
  slug: string,
  load: (slug: string) => Promise<Tournament | null> = getSharedTournament
): Promise<Response> {
  const tournament = await load(slug);
  if (!tournament) {
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  const summary = summarizeTournament(tournament);
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: '64px 72px',
          background: 'linear-gradient(135deg, #0a0a0f 0%, #12121a 60%, #1a0a24 100%)',
          color: '#ffffff',
          fontFamily: 'sans-serif',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 30, color: '#00f5ff' }}>
          <div style={{ display: 'flex', width: 18, height: 18, borderRadius: 9, background: '#ff00ff' }} />
          Bracket Magic
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <div
            style={{
              display: 'flex',
              fontSize: summary.name.length > 40 ? 64 : 84,
              fontWeight: 700,
              lineHeight: 1.05,
              maxWidth: 1050,
            }}
          >
            {summary.name.length > 80 ? `${summary.name.slice(0, 77)}...` : summary.name}
          </div>
          <div style={{ display: 'flex', gap: 20, fontSize: 32, color: '#a0a0b0' }}>
            <span>{summary.format}</span>
            <span>·</span>
            <span>{summary.players} players</span>
          </div>
        </div>
        <div style={{ display: 'flex', fontSize: 40, fontWeight: 700, color: summary.champion ? '#ffd700' : '#39ff14' }}>
          {summary.champion ? `Champion: ${summary.champion}` : summary.status}
        </div>
      </div>
    ),
    { ...OG_IMAGE_SIZE, headers: { 'Cache-Control': 'no-store' } }
  );
}
