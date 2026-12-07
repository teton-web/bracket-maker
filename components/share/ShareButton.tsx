'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { useSync } from '@/components/sync/SyncProvider';
import { authClient } from '@/lib/auth/client';
import { sessionUserId } from '@/lib/auth/session-user';
import { SHARE_USER_HEADER, sharePath } from '@/lib/share/slug';
import type { ShareLink } from '@/lib/share/store';

function shareUrl(slug: string) {
  return `${window.location.origin}${sharePath(slug)}`;
}

async function copyLink(slug: string) {
  try {
    await navigator.clipboard.writeText(shareUrl(slug));
    toast.success('Link copied');
  } catch {
    toast.error("Couldn't copy the link. Select it and copy it instead.");
  }
}

/** Create, copy and revoke links for a synced tournament the signed-in user owns. */
function ShareLinks({ tournamentId, userId }: { tournamentId: string; userId: string }) {
  const [links, setLinks] = useState<ShareLink[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const activeScopeRef = useRef<{ active: boolean; userId: string; tournamentId: string }>({
    active: true,
    userId,
    tournamentId,
  });

  useEffect(() => {
    const scope = { active: true, userId, tournamentId };
    activeScopeRef.current = scope;
    const controller = new AbortController();

    fetch(`/api/shares?tournamentId=${encodeURIComponent(tournamentId)}`, {
      headers: { [SHARE_USER_HEADER]: userId },
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`status ${response.status}`);
        return ((await response.json()) as { shares: ShareLink[] }).shares;
      })
      .then((shares) => {
        if (scope.active && activeScopeRef.current === scope) setLinks(shares);
      })
      .catch(() => {
        if (scope.active && activeScopeRef.current === scope) setLoadError(true);
      });

    return () => {
      scope.active = false;
      controller.abort();
    };
  }, [tournamentId, userId]);

  async function createLink() {
    const scope = activeScopeRef.current;
    if (!scope.active || scope.userId !== userId) return;
    setBusy(true);
    try {
      const response = await fetch('/api/shares', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [SHARE_USER_HEADER]: userId,
        },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ tournamentId }),
      });
      if (!scope.active || activeScopeRef.current !== scope) return;
      if (!response.ok) throw new Error(`status ${response.status}`);
      const { share } = (await response.json()) as { share: ShareLink };
      if (!scope.active || activeScopeRef.current !== scope) return;
      setLinks((current) => [...(current ?? []), share]);
      toast.success('Share link created');
    } catch {
      if (!scope.active || activeScopeRef.current !== scope) return;
      toast.error("Couldn't create a share link. Try again once the tournament has synced.");
    } finally {
      if (scope.active && activeScopeRef.current === scope) {
        setBusy(false);
      }
    }
  }

  async function revokeLink(slug: string) {
    const scope = activeScopeRef.current;
    if (!scope.active || scope.userId !== userId) return;
    if (!window.confirm('Revoke this link? Anyone who opens it will see "not found".')) return;
    if (!scope.active || activeScopeRef.current !== scope) return;
    setBusy(true);
    try {
      const response = await fetch('/api/shares', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          [SHARE_USER_HEADER]: userId,
        },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ slug }),
      });
      if (!scope.active || activeScopeRef.current !== scope) return;
      if (!response.ok && response.status !== 404) throw new Error(`status ${response.status}`);
      setLinks((current) => (current ?? []).filter((link) => link.slug !== slug));
      toast.success('Link revoked');
    } catch {
      if (!scope.active || activeScopeRef.current !== scope) return;
      toast.error("Couldn't revoke the link. Try again.");
    } finally {
      if (scope.active && activeScopeRef.current === scope) {
        setBusy(false);
      }
    }
  }

  return (
    <div className="space-y-4" data-testid="share-links">
      <p className="text-sm text-[var(--text-secondary)]">
        Anyone with a link can view this bracket without signing in. They can&apos;t change anything.
      </p>
      {loadError ? (
        <p role="alert" className="text-sm text-red-400">
          Couldn&apos;t load your share links.
        </p>
      ) : links === null ? (
        <p className="text-sm text-[var(--text-muted)]">Loading links…</p>
      ) : links.length === 0 ? (
        <p className="text-sm text-[var(--text-muted)]">No links yet.</p>
      ) : (
        <ul className="space-y-2">
          {links.map((link) => (
            <li key={link.slug} className="flex flex-col gap-2 sm:flex-row sm:items-center" data-testid="share-link">
              <input
                readOnly
                aria-label="Share link"
                value={shareUrl(link.slug)}
                onFocus={(event) => event.currentTarget.select()}
                className="min-w-0 flex-1 rounded border border-[var(--border-dim)] bg-[var(--bg-dark)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
              <div className="flex gap-2">
                <Button size="sm" variant="secondary" onClick={() => void copyLink(link.slug)}>
                  Copy
                </Button>
                <Button size="sm" variant="danger" disabled={busy} onClick={() => void revokeLink(link.slug)}>
                  Revoke
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {/* Not before the links made earlier have loaded: their answer would replace a new one */}
      <Button onClick={() => void createLink()} disabled={busy || loadError || links === null} className="w-full">
        Create share link
      </Button>
    </div>
  );
}

function SharePanel({ tournamentId }: { tournamentId: string }) {
  const { data, isPending } = authClient.useSession();
  const userId = sessionUserId(data);
  const { userId: syncUserId, status, syncedTournamentIds } = useSync();

  if (!userId) {
    if (isPending) return <p className="text-sm text-[var(--text-muted)]">Checking your account…</p>;
    return (
      <div data-testid="share-hint" className="space-y-3 text-[var(--text-secondary)]">
        <p>Sign in to share a read-only link to this tournament.</p>
        <p className="text-sm text-[var(--text-muted)]">
          Signed-in tournaments sync to your account, and synced tournaments can be shared.
        </p>
        <Link
          href="/auth/sign-in"
          className="inline-block rounded-lg border border-[var(--border-dim)] px-4 py-2 text-sm text-[var(--neon-cyan)] hover:bg-white/5"
        >
          Sign in to share
        </Link>
      </div>
    );
  }

  if (syncUserId !== userId) {
    return <p className="text-sm text-[var(--text-muted)]">Checking your account…</p>;
  }

  if (!syncedTournamentIds.has(tournamentId)) {
    return (
      <p data-testid="share-hint" className="text-[var(--text-secondary)]">
        {status === 'unavailable'
          ? "Sharing needs cloud sync, which isn't available right now."
          : status === 'syncing'
            ? 'This tournament is syncing to your account. Sharing opens once it has synced.'
            : "This tournament isn't in your account, so it can't be shared. Tournaments you kept on this device stay local."}
      </p>
    );
  }

  return <ShareLinks key={`${userId}:${tournamentId}`} tournamentId={tournamentId} userId={userId} />;
}

/** Share button for the tournament page; the dialog explains what guests need to do. */
export function ShareButton({ tournamentId }: { tournamentId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)} variant="secondary" size="sm">
        Share
      </Button>
      <Modal isOpen={open} onClose={() => setOpen(false)} title="Share tournament" size="lg">
        <SharePanel tournamentId={tournamentId} />
      </Modal>
    </>
  );
}
