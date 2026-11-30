import { OG_IMAGE_ALT, renderShareImage } from '@/lib/share/og-image';

export const dynamic = 'force-dynamic';
export const alt = OG_IMAGE_ALT;
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return renderShareImage(slug);
}
