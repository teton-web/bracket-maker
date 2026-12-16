'use client';

import { useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import type { Player } from '@/types/tournament';
import { cn } from '@/lib/utils';
import { MAX_NAME_LENGTH, clampName, normalizeNameInput } from '@/lib/validators';

interface PlayerFormProps {
  onAdd: (player: Player) => boolean | void;
}

export function PlayerForm({ onAdd }: PlayerFormProps) {
  const [name, setName] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = normalizeNameInput(name);
    if (!trimmed) return;

    const player: Player = {
      id: uuidv4(),
      name: trimmed,
      seed: 0, // Will be set by PlayerList
    };

    if (onAdd(player) === false) return;
    setName('');
  };

  return (
    <form onSubmit={handleSubmit} className="flex gap-2">
      <input
        type="text"
        value={name}
        onChange={(e) => setName(clampName(e.target.value))}
        maxLength={MAX_NAME_LENGTH}
        placeholder="Enter player name"
        className={cn(
          'min-w-0 flex-1 rounded border border-gray-300 px-4 py-2',
          'dark:border-gray-600 dark:bg-gray-700'
        )}
      />
      <button
        type="submit"
        aria-label="Add player"
        className={cn(
          'rounded px-6 py-2 font-medium text-white',
          'bg-green-600 hover:bg-green-700',
          'dark:bg-green-700 dark:hover:bg-green-600'
        )}
      >
        Add
      </button>
    </form>
  );
}
