import dagre from 'dagre';
import type { Node, Edge } from '@xyflow/react';
import type { Match, Player, TournamentFormat, TournamentFormatConfig } from '@/types/tournament';

// Node dimensions (sized to match actual rendered MatchNode cards so nodes never overlap)
export const MATCH_NODE_WIDTH = 220;
export const MATCH_NODE_HEIGHT = 164;
const CHAMPION_NODE_WIDTH = 280;
const CHAMPION_NODE_HEIGHT = 160;
const GROUP_NODE_WIDTH = 320;
const GROUP_NODE_HEIGHT = 280;
const STANDINGS_NODE_WIDTH = 350;
const STANDINGS_NODE_HEIGHT = 400;

// Spacing
const HORIZONTAL_SPACING = 90;
const VERTICAL_SPACING = 36;
const MAX_LAYOUT_EXPONENT = 20;

function groupMatchesByRound(matches: Match[]): { rounds: number[]; byRound: Map<number, Match[]> } {
  const byRound = new Map<number, Match[]>();
  for (const match of matches) {
    const bucket = byRound.get(match.round);
    if (bucket) bucket.push(match);
    else byRound.set(match.round, [match]);
  }
  for (const bucket of byRound.values()) {
    bucket.sort((a, b) => a.position - b.position);
  }
  const rounds = Array.from(byRound.keys()).sort((a, b) => a - b);
  return { rounds, byRound };
}

function isDeadMatch(match: Match): boolean {
  return match.isBye && !match.winnerId;
}

function hasRealLoser(match: Match): boolean {
  return Boolean(match.winnerId && !match.isBye && match.player1Id && match.player2Id);
}

export interface BracketNode extends Node {
  data: {
    match?: Match;
    matches?: Match[];
    player?: Player;
    players: Player[];
    isChampion?: boolean;
    groupId?: string;
    groupMatches?: Match[];
    swissRound?: number;
    roundMatches?: Match[];
    standings?: { playerId: string; wins: number; losses: number }[];
    onMatchClick?: (match: Match) => void;
    onOverrideClick?: (match: Match) => void;
    activeMatchId?: string;
  };
}

export interface BracketEdge extends Edge {
  data?: {
    isWinnerPath?: boolean;
    isLoserPath?: boolean;
    isAnimated?: boolean;
  };
}

export interface LayoutResult {
  nodes: BracketNode[];
  edges: BracketEdge[];
}

/**
 * Generate React Flow layout for single elimination bracket
 */
export function layoutSingleElimination(
  matches: Match[],
  players: Player[],
  winner: Player | null,
  callbacks: {
    onMatchClick?: (match: Match) => void;
    onOverrideClick?: (match: Match) => void;
    activeMatchId?: string;
  }
): LayoutResult {
  const nodes: BracketNode[] = [];
  const edges: BracketEdge[] = [];
  
  const winnersMatches = matches.filter(m => m.bracket === 'winners');
  const { rounds, byRound } = groupMatchesByRound(winnersMatches);

  // Position matches: the first round has spacingMultiplier = 1, and each later round
  // doubles spacing so every match sits vertically centered between its two feeders.
  const colPitch = MATCH_NODE_WIDTH + HORIZONTAL_SPACING;
  const rowPitch = MATCH_NODE_HEIGHT + VERTICAL_SPACING;
  rounds.forEach((round, roundIndex) => {
    const roundMatches = byRound.get(round) ?? [];
    const spacingMultiplier = Math.pow(2, Math.min(roundIndex, MAX_LAYOUT_EXPONENT));

    roundMatches.forEach((match, index) => {
      const x = roundIndex * colPitch;
      const y = index * rowPitch * spacingMultiplier +
                ((spacingMultiplier - 1) * rowPitch) / 2;

      nodes.push({
        id: match.id,
        type: 'matchNode',
        position: { x, y },
        data: {
          match,
          players,
          ...callbacks,
        },
      });

      // Create edge to next match (dimmed structural track while pending, glowing when decided)
      if (match.nextMatchId && !isDeadMatch(match)) {
        edges.push({
          id: `${match.id}->${match.nextMatchId}`,
          source: match.id,
          target: match.nextMatchId,
          sourceHandle: 'right',
          targetHandle: 'left',
          type: 'bracketEdge',
          data: {
            isWinnerPath: Boolean(match.winnerId),
            isAnimated: false,
          },
        });
      }
    });
  });

  // Add champion node if tournament is complete
  if (winner && rounds.length > 0) {
    const finalRound = rounds[rounds.length - 1];
    const finalMatch = byRound.get(finalRound)?.[0];
    if (finalMatch) {
      const x = rounds.length * colPitch;
      const y = (nodes.find(n => n.id === finalMatch.id)?.position.y || 0);
      
      nodes.push({
        id: 'champion',
        type: 'championNode',
        position: { x, y },
        data: {
          player: winner,
          players,
          isChampion: true,
        },
      });
      
      edges.push({
        id: `${finalMatch.id}->champion`,
        source: finalMatch.id,
        target: 'champion',
        sourceHandle: 'right',
        targetHandle: 'left',
        type: 'bracketEdge',
        data: {
          isWinnerPath: true,
        },
      });
    }
  }
  
  return { nodes, edges };
}

/**
 * Generate React Flow layout for double elimination bracket
 */
export function layoutDoubleElimination(
  matches: Match[],
  players: Player[],
  winner: Player | null,
  callbacks: {
    onMatchClick?: (match: Match) => void;
    onOverrideClick?: (match: Match) => void;
    activeMatchId?: string;
  }
): LayoutResult {
  const nodes: BracketNode[] = [];
  const edges: BracketEdge[] = [];
  
  const winnersMatches = matches.filter(m => m.bracket === 'winners');
  const losersMatches = matches.filter(m => m.bracket === 'losers');
  const grandFinalsMatches = matches
    .filter(m => m.bracket === 'grand-finals')
    .sort((a, b) => a.round - b.round);
  
  const winnersGroup = groupMatchesByRound(winnersMatches);
  const losersGroup = groupMatchesByRound(losersMatches);

  const colPitch = MATCH_NODE_WIDTH + HORIZONTAL_SPACING;
  const rowPitch = MATCH_NODE_HEIGHT + VERTICAL_SPACING;

  // Calculate winners bracket height for losers offset
  const winnersRound1Count = Math.max(1, winnersGroup.byRound.get(1)?.length ?? 0);
  const winnersHeight = winnersRound1Count * rowPitch;
  const losersOffsetY = winnersHeight + 120;

  // Layout winners bracket
  winnersGroup.rounds.forEach((round, roundIndex) => {
    const roundMatches = winnersGroup.byRound.get(round) ?? [];
    const spacingMultiplier = Math.pow(2, Math.min(roundIndex, MAX_LAYOUT_EXPONENT));

    roundMatches.forEach((match, index) => {
      const x = roundIndex * colPitch;
      const y = index * rowPitch * spacingMultiplier +
                ((spacingMultiplier - 1) * rowPitch) / 2;

      nodes.push({
        id: match.id,
        type: 'matchNode',
        position: { x, y },
        data: { match, players, ...callbacks },
      });

      // Winner advancement edge
      if (match.nextMatchId && !isDeadMatch(match)) {
        edges.push({
          id: `${match.id}->${match.nextMatchId}`,
          source: match.id,
          target: match.nextMatchId,
          sourceHandle: 'right',
          targetHandle: 'left',
          type: 'bracketEdge',
          data: { isWinnerPath: Boolean(match.winnerId), isAnimated: false },
        });
      }

      // Loser drop-down edge (only when a real match produced a loser, never on byes)
      if (match.loserNextMatchId && hasRealLoser(match)) {
        edges.push({
          id: `${match.id}->${match.loserNextMatchId}-loser`,
          source: match.id,
          target: match.loserNextMatchId,
          sourceHandle: 'bottom',
          targetHandle: 'top',
          type: 'bracketEdge',
          data: { isLoserPath: true, isAnimated: false },
        });
      }
    });
  });

  // Layout losers bracket: each losers round gets its own column so odd/even
  // rounds never stack on top of each other, and pairs of rounds (1-2, 3-4, ...)
  // double their vertical spacing as match counts halve.
  losersGroup.rounds.forEach((round, roundIndex) => {
    const roundMatches = losersGroup.byRound.get(round) ?? [];
    const pairIndex = Math.floor(roundIndex / 2);
    const spacingMultiplier = Math.pow(2, Math.min(pairIndex, MAX_LAYOUT_EXPONENT));

    roundMatches.forEach((match, index) => {
      const x = roundIndex * colPitch;
      const y = losersOffsetY +
                index * rowPitch * spacingMultiplier +
                ((spacingMultiplier - 1) * rowPitch) / 2;

      nodes.push({
        id: match.id,
        type: 'matchNode',
        position: { x, y },
        data: { match, players, ...callbacks },
      });

      if (match.nextMatchId && !isDeadMatch(match)) {
        edges.push({
          id: `${match.id}->${match.nextMatchId}`,
          source: match.id,
          target: match.nextMatchId,
          sourceHandle: 'right',
          targetHandle: 'left',
          type: 'bracketEdge',
          data: { isWinnerPath: Boolean(match.winnerId), isAnimated: false },
        });
      }
    });
  });

  // Layout grand finals to the right of whichever bracket has more columns
  const gfX = Math.max(winnersGroup.rounds.length, losersGroup.rounds.length) * colPitch;
  const finalWinnersRound = winnersGroup.rounds[winnersGroup.rounds.length - 1];
  const finalLosersRound = losersGroup.rounds[losersGroup.rounds.length - 1];
  const winnersFinalMatch = finalWinnersRound !== undefined ? winnersGroup.byRound.get(finalWinnersRound)?.[0] : undefined;
  const losersFinalMatch = finalLosersRound !== undefined ? losersGroup.byRound.get(finalLosersRound)?.[0] : undefined;
  const winnersFinalNode = winnersFinalMatch ? nodes.find(n => n.id === winnersFinalMatch.id) : undefined;
  const losersFinalNode = losersFinalMatch ? nodes.find(n => n.id === losersFinalMatch.id) : undefined;
  const gfY = winnersFinalNode && losersFinalNode
    ? (winnersFinalNode.position.y + losersFinalNode.position.y) / 2
    : winnersFinalNode?.position.y ?? 0;

  const gf1 = grandFinalsMatches.find(m => m.round === 1);
  const gf2 = grandFinalsMatches.find(m => m.round === 2);
  const finishedWithoutReset = Boolean(gf1?.winnerId && gf1.winnerId === gf1.player1Id);
  const resetTriggered = Boolean(gf1?.winnerId && gf1.winnerId === gf1.player2Id);

  if (gf1) {
    nodes.push({
      id: gf1.id,
      type: 'matchNode',
      position: { x: gfX, y: gfY },
      data: { match: gf1, players, ...callbacks },
    });
  }

  // Show the bracket-reset slot while GF1 is undecided or when a reset is triggered;
  // omit it once the winners-bracket champion wins GF1 outright so GF1 connects
  // straight to the Champion card with no empty box in between.
  if (gf2 && !finishedWithoutReset) {
    nodes.push({
      id: gf2.id,
      type: 'matchNode',
      position: { x: gfX + colPitch, y: gfY },
      data: { match: gf2, players, ...callbacks },
    });

    if (gf1) {
      edges.push({
        id: `${gf1.id}->${gf2.id}`,
        source: gf1.id,
        target: gf2.id,
        sourceHandle: 'right',
        targetHandle: 'left',
        type: 'bracketEdge',
        data: { isWinnerPath: resetTriggered, isAnimated: false },
      });
    }
  }
  
  // Champion node attaches to the actual deciding Grand Finals match
  if (winner) {
    const decidingGF = gf2?.winnerId ? gf2 : finishedWithoutReset ? gf1 : undefined;
    const decidingNode = decidingGF ? nodes.find(n => n.id === decidingGF.id) : undefined;
    if (decidingGF && decidingNode) {
      nodes.push({
        id: 'champion',
        type: 'championNode',
        position: { 
          x: decidingNode.position.x + colPitch, 
          y: decidingNode.position.y,
        },
        data: { player: winner, players, isChampion: true },
      });
      
      edges.push({
        id: `${decidingGF.id}->champion`,
        source: decidingGF.id,
        target: 'champion',
        sourceHandle: 'right',
        targetHandle: 'left',
        type: 'bracketEdge',
        data: { isWinnerPath: true },
      });
    }
  }
  
  return { nodes, edges };
}

/**
 * Generate React Flow layout for round robin
 */
export function layoutRoundRobin(
  matches: Match[],
  players: Player[],
  callbacks: {
    onMatchClick?: (match: Match) => void;
    activeMatchId?: string;
  }
): LayoutResult {
  const nodes: BracketNode[] = [];
  const edges: BracketEdge[] = [];
  
  // Group matches by round
  const matchesByRound = new Map<number, Match[]>();
  matches.forEach(match => {
    const round = match.round;
    if (!matchesByRound.has(round)) {
      matchesByRound.set(round, []);
    }
    matchesByRound.get(round)!.push(match);
  });
  
  const rounds = Array.from(matchesByRound.keys()).sort((a, b) => a - b);
  
  // Add standings node on the left
  nodes.push({
    id: 'standings',
    type: 'standingsNode',
    position: { x: 0, y: 0 },
    data: {
      players,
      matches,
    },
  });
  
  // Layout match nodes in a grid
  const matchesPerRow = 3;
  const startX = STANDINGS_NODE_WIDTH + HORIZONTAL_SPACING;
  
  rounds.forEach((round, roundIndex) => {
    const roundMatches = matchesByRound.get(round) || [];
    
    roundMatches.forEach((match, matchIndex) => {
      const col = matchIndex % matchesPerRow;
      const row = Math.floor(matchIndex / matchesPerRow);
      
      const x = startX + col * (MATCH_NODE_WIDTH + HORIZONTAL_SPACING / 2);
      const y = roundIndex * (roundMatches.length > matchesPerRow ? 2 : 1) * (MATCH_NODE_HEIGHT + VERTICAL_SPACING) + 
                row * (MATCH_NODE_HEIGHT + VERTICAL_SPACING);
      
      nodes.push({
        id: match.id,
        type: 'matchNode',
        position: { x, y },
        data: { match, players, ...callbacks },
      });
    });
  });
  
  return { nodes, edges };
}

/**
 * Generate React Flow layout for Swiss system
 */
export function layoutSwiss(
  matches: Match[],
  players: Player[],
  currentRound: number,
  callbacks: {
    onMatchClick?: (match: Match) => void;
    activeMatchId?: string;
  }
): LayoutResult {
  const nodes: BracketNode[] = [];
  const edges: BracketEdge[] = [];
  
  // Group matches by round
  const matchesByRound = new Map<number, Match[]>();
  matches.forEach(match => {
    if (!matchesByRound.has(match.round)) {
      matchesByRound.set(match.round, []);
    }
    matchesByRound.get(match.round)!.push(match);
  });
  
  // Add standings node
  nodes.push({
    id: 'standings',
    type: 'standingsNode',
    position: { x: 0, y: 0 },
    data: { players, matches },
  });
  
  // Layout rounds as columns
  const rounds = Array.from(matchesByRound.keys()).sort((a, b) => a - b);
  const startX = STANDINGS_NODE_WIDTH + HORIZONTAL_SPACING;
  
  rounds.forEach((round, roundIndex) => {
    const roundMatches = matchesByRound.get(round) || [];
    const x = startX + roundIndex * (MATCH_NODE_WIDTH + HORIZONTAL_SPACING);
    
    roundMatches.forEach((match, index) => {
      const y = index * (MATCH_NODE_HEIGHT + VERTICAL_SPACING / 2);
      
      nodes.push({
        id: match.id,
        type: 'matchNode',
        position: { x, y },
        data: { match, players, ...callbacks },
      });
    });
  });
  
  return { nodes, edges };
}

/**
 * Generate React Flow layout for group knockout
 */
export function layoutGroupKnockout(
  matches: Match[],
  players: Player[],
  formatConfig: TournamentFormatConfig | undefined,
  groupStageComplete: boolean,
  winner: Player | null,
  callbacks: {
    onMatchClick?: (match: Match) => void;
    onOverrideClick?: (match: Match) => void;
    activeMatchId?: string;
  }
): LayoutResult {
  const nodes: BracketNode[] = [];
  const edges: BracketEdge[] = [];
  
  const matchesByGroup = new Map<string, Match[]>();
  const playerIdsByGroup = new Map<string, Set<string>>();
  const knockoutMatches: Match[] = [];

  for (const match of matches) {
    if (match.bracket === 'group') {
      if (!match.groupId) continue;
      let bucket = matchesByGroup.get(match.groupId);
      let groupPlayerIds = playerIdsByGroup.get(match.groupId);
      if (!bucket || !groupPlayerIds) {
        bucket = [];
        groupPlayerIds = new Set<string>();
        matchesByGroup.set(match.groupId, bucket);
        playerIdsByGroup.set(match.groupId, groupPlayerIds);
      }
      bucket.push(match);
      if (match.player1Id) groupPlayerIds.add(match.player1Id);
      if (match.player2Id) groupPlayerIds.add(match.player2Id);
    } else {
      knockoutMatches.push(match);
    }
  }

  const playerById = new Map<string, { player: Player; order: number }>();
  for (let i = 0; i < players.length; i++) {
    const player = players[i];
    playerById.set(player.id, { player, order: i });
  }

  const sortedGroups = Array.from(matchesByGroup.keys()).sort();

  // Layout group nodes
  const groupsPerRow = 2;
  sortedGroups.forEach((groupId, index) => {
    const col = index % groupsPerRow;
    const row = Math.floor(index / groupsPerRow);

    const x = col * (GROUP_NODE_WIDTH + HORIZONTAL_SPACING);
    const y = row * (GROUP_NODE_HEIGHT + VERTICAL_SPACING);

    const thisGroupMatches = matchesByGroup.get(groupId) ?? [];
    const groupPlayerIds = playerIdsByGroup.get(groupId);
    const groupPlayers: { player: Player; order: number }[] = [];
    if (groupPlayerIds) {
      for (const playerId of groupPlayerIds) {
        const entry = playerById.get(playerId);
        if (entry) groupPlayers.push(entry);
      }
      groupPlayers.sort((a, b) => a.order - b.order);
    }

    nodes.push({
      id: `group-${groupId}`,
      type: 'groupNode',
      position: { x, y },
      data: {
        groupId,
        groupMatches: thisGroupMatches,
        players: groupPlayers.map((entry) => entry.player),
        ...callbacks,
      },
    });
  });
  
  // If group stage complete, add knockout bracket
  if (groupStageComplete && knockoutMatches.length > 0) {
    const knockoutStartX = Math.ceil(sortedGroups.length / groupsPerRow) > 1 
      ? 2 * (GROUP_NODE_WIDTH + HORIZONTAL_SPACING)
      : sortedGroups.length * (GROUP_NODE_WIDTH + HORIZONTAL_SPACING);
    
    const isDoubleElimKnockout =
      formatConfig?.knockoutFormat === 'double-elimination' ||
      knockoutMatches.some(m => m.bracket === 'losers' || m.bracket === 'grand-finals');

    const knockoutLayout = isDoubleElimKnockout
      ? layoutDoubleElimination(knockoutMatches, players, winner, callbacks)
      : layoutSingleElimination(knockoutMatches, players, winner, callbacks);
    
    // Offset knockout nodes
    knockoutLayout.nodes.forEach(node => {
      node.position.x += knockoutStartX;
      nodes.push(node);
    });
    
    edges.push(...knockoutLayout.edges);
  }
  
  return { nodes, edges };
}

/**
 * Apply dagre layout algorithm for automatic positioning
 */
export function applyDagreLayout(
  nodes: BracketNode[],
  edges: BracketEdge[],
  direction: 'LR' | 'TB' = 'LR'
): { nodes: BracketNode[]; edges: BracketEdge[] } {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: direction, nodesep: VERTICAL_SPACING, ranksep: HORIZONTAL_SPACING });
  g.setDefaultEdgeLabel(() => ({}));
  
  nodes.forEach(node => {
    const width = node.type === 'championNode' ? CHAMPION_NODE_WIDTH :
                  node.type === 'groupNode' ? GROUP_NODE_WIDTH :
                  node.type === 'standingsNode' ? STANDINGS_NODE_WIDTH :
                  MATCH_NODE_WIDTH;
    const height = node.type === 'championNode' ? CHAMPION_NODE_HEIGHT :
                   node.type === 'groupNode' ? GROUP_NODE_HEIGHT :
                   node.type === 'standingsNode' ? STANDINGS_NODE_HEIGHT :
                   MATCH_NODE_HEIGHT;
    g.setNode(node.id, { width, height });
  });
  
  edges.forEach(edge => {
    g.setEdge(edge.source, edge.target);
  });
  
  dagre.layout(g);
  
  const layoutedNodes = nodes.map(node => {
    const nodeWithPosition = g.node(node.id);
    return {
      ...node,
      position: {
        x: nodeWithPosition.x - nodeWithPosition.width / 2,
        y: nodeWithPosition.y - nodeWithPosition.height / 2,
      },
    };
  });
  
  return { nodes: layoutedNodes, edges };
}

/**
 * Main layout function that routes to format-specific layout
 */
export function generateBracketLayout(
  matches: Match[],
  players: Player[],
  format: TournamentFormat,
  options: {
    formatConfig?: TournamentFormatConfig;
    currentSwissRound?: number;
    groupStageComplete?: boolean;
    winner?: Player | null;
    onMatchClick?: (match: Match) => void;
    onOverrideClick?: (match: Match) => void;
    activeMatchId?: string;
  }
): LayoutResult {
  const callbacks = {
    onMatchClick: options.onMatchClick,
    onOverrideClick: options.onOverrideClick,
    activeMatchId: options.activeMatchId,
  };
  
  switch (format) {
    case 'single-elimination':
      return layoutSingleElimination(matches, players, options.winner || null, callbacks);
    
    case 'double-elimination':
      return layoutDoubleElimination(matches, players, options.winner || null, callbacks);
    
    case 'round-robin':
      return layoutRoundRobin(matches, players, callbacks);
    
    case 'swiss':
      return layoutSwiss(matches, players, options.currentSwissRound || 1, callbacks);
    
    case 'group-knockout':
      return layoutGroupKnockout(
        matches,
        players,
        options.formatConfig,
        options.groupStageComplete || false,
        options.winner || null,
        callbacks
      );
    
    default:
      return { nodes: [], edges: [] };
  }
}
