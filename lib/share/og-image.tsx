import { ImageResponse } from 'next/og';
import type { Tournament } from '@/types/tournament';
import { getSharedTournament } from '@/lib/share/server';
import { summarizeTournament } from '@/lib/share/summary';

export const OG_IMAGE_SIZE = { width: 1200, height: 630 };
export const OG_IMAGE_ALT = 'Tournament bracket shared from Bracket Magic';

const MAX_OG_NAME_LENGTH = 80;
const MAX_OG_CHAMPION_LENGTH = 60;
const MAX_OG_LABEL_LENGTH = 48;
/** Maximum UTF-16 code units sliced before Unicode normalization and cleanup. */
export const MAX_OG_INPUT_CODE_UNITS = 256;

function sliceSurrogateSafe(input: string, maxCodeUnits: number): string {
  if (input.length <= maxCodeUnits) return input;
  let end = maxCodeUnits;
  if (end > 0) {
    const lastCodeUnit = input.charCodeAt(end - 1);
    if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
      end -= 1;
    }
  }
  return input.slice(0, end);
}

/**
 * Normalize dynamic text to printable ASCII supported by the bundled local font so
 * OG image rendering never triggers remote font/emoji lookups or fallback error logs.
 * Slices a bounded surrogate-safe prefix before normalization so work stays bounded
 * regardless of stored text length.
 */
export function sanitizeOgText(input: string, maxLength: number, fallback = ''): string {
  const bounded = sliceSurrogateSafe(input, MAX_OG_INPUT_CODE_UNITS);
  const normalized = bounded
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) return fallback;
  if (normalized.length <= maxLength) return normalized;
  return maxLength > 3 ? `${normalized.slice(0, maxLength - 3).trimEnd()}...` : normalized.slice(0, maxLength);
}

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
  const titleText = sanitizeOgText(summary.name, MAX_OG_NAME_LENGTH, 'Shared Tournament');
  const formatText = sanitizeOgText(summary.format, MAX_OG_LABEL_LENGTH, 'Tournament');
  const statusText = sanitizeOgText(summary.status, MAX_OG_LABEL_LENGTH, 'In progress');
  const championText = summary.champion ? sanitizeOgText(summary.champion, MAX_OG_CHAMPION_LENGTH) : '';
  const footerText = summary.champion
    ? championText
      ? `Champion: ${championText}`
      : 'Completed'
    : statusText;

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
              fontSize: titleText.length > 40 ? 64 : 84,
              fontWeight: 700,
              lineHeight: 1.05,
              maxWidth: 1050,
            }}
          >
            {titleText}
          </div>
          <div style={{ display: 'flex', gap: 20, fontSize: 32, color: '#a0a0b0' }}>
            <span>{formatText}</span>
            <span>·</span>
            <span>{summary.players} players</span>
          </div>
        </div>
        <div style={{ display: 'flex', fontSize: 40, fontWeight: 700, color: summary.champion ? '#ffd700' : '#39ff14' }}>
          {footerText}
        </div>
      </div>
    ),
    { ...OG_IMAGE_SIZE, headers: { 'Cache-Control': 'no-store' } }
  );
}
