'use client';

import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import type { ImportOffer } from './SyncProvider';

function count(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * First-sign-in prompt (BM-8): upload what this browser saved before signing in, or keep
 * it on this device. Either answer is remembered for this account; "Not now" asks again
 * at the next sign-in.
 */
export function ImportPrompt({
  offer,
  onImport,
  onKeepLocal,
  onLater,
}: {
  offer: ImportOffer;
  onImport: () => void;
  onKeepLocal: () => void;
  onLater: () => void;
}) {
  const parts = [
    offer.tournaments > 0 ? count(offer.tournaments, 'tournament', 'tournaments') : null,
    offer.playerLists > 0 ? count(offer.playerLists, 'player list', 'player lists') : null,
  ].filter(Boolean);

  return (
    <Modal isOpen onClose={onLater} title="Add this browser's data to your account?" size="md">
      <div data-testid="import-prompt" className="space-y-4 text-[var(--text-secondary)]">
        <p>
          This browser has <strong className="text-[var(--text-primary)]">{parts.join(' and ')}</strong> saved from
          before you signed in.
        </p>
        <p>
          Import them to sync them to your account and your other devices. If you keep them on this device, they stay
          in this browser only and you won&apos;t be asked again.
        </p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button variant="secondary" className="flex-1" onClick={onKeepLocal}>
            Keep on this device
          </Button>
          <Button variant="primary" className="flex-1" onClick={onImport}>
            Import to my account
          </Button>
        </div>
        <button
          type="button"
          onClick={onLater}
          className="w-full cursor-pointer text-center text-sm text-[var(--text-muted)] hover:text-[var(--neon-cyan)]"
        >
          Not now
        </button>
      </div>
    </Modal>
  );
}
