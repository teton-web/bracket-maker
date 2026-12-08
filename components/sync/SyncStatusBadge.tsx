'use client';

import { cn } from '@/lib/utils';
import { useSync, type SyncStatus } from './SyncProvider';

const LABELS: Record<Exclude<SyncStatus, 'signed-out'>, string> = {
  syncing: 'Syncing…',
  synced: 'Synced',
  'needs-attention': 'Needs attention',
  offline: 'Offline',
  error: 'Sync error',
  unavailable: 'Sync off',
};

const DOT: Record<Exclude<SyncStatus, 'signed-out'>, string> = {
  syncing: 'bg-[var(--neon-cyan)] animate-pulse',
  synced: 'bg-[var(--neon-green)]',
  'needs-attention': 'bg-amber-400',
  offline: 'bg-[var(--text-muted)]',
  error: 'bg-red-500',
  unavailable: 'bg-[var(--text-muted)]',
};

/** Cloud sync state for signed-in users; renders nothing for guests. Click to sync now. */
export function SyncStatusBadge({ className }: { className?: string }) {
  const { status, detail, lastSyncedAt, syncNow } = useSync();
  if (status === 'signed-out') return null;

  const label = LABELS[status];
  const synced = lastSyncedAt ? `Last synced ${new Date(lastSyncedAt).toLocaleTimeString()}.` : null;
  const description = [detail, status === 'synced' ? synced : null].filter(Boolean).join(' ');

  return (
    <>
      <button
        type="button"
        data-testid="sync-status"
        data-status={status}
        onClick={syncNow}
        title={description ? `${description} Click to sync now.` : 'Click to sync now.'}
        className={cn(
          'flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-dim)] px-2.5 py-1.5',
          'text-xs uppercase tracking-wide text-[var(--text-secondary)] hover:text-[var(--neon-cyan)]',
          className
        )}
      >
        <span aria-hidden="true" className={cn('h-2 w-2 rounded-full', DOT[status])} />
        <span>{label}</span>
        <span className="sr-only">. Cloud sync. {description} Sync now.</span>
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {`Cloud sync: ${label}`}
      </span>
    </>
  );
}
