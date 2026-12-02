import { describe, expect, it, vi } from 'vitest';
import {
  PlayerProjectionService,
  stripTrailingDefenseSuffix,
} from '../src/projection/service.js';
import * as playerProjection from '../src/projection/player-projection.js';
import type { NflverseClient } from '../src/nflverse/client.js';
import type { SleeperClient } from '../src/sleeper/client.js';
import type { WeatherClient } from '../src/weather/client.js';
import { game, league, stat } from './analysis-fixtures.js';

describe('PlayerProjectionService positional caching and residual shrinkage', () => {
  it('reuses cached positional priors and pooled residuals across batch player projections', async () => {
    const positionRows = Array.from({ length: 12 }, (_, pIdx) =>
      [1, 2, 3, 4, 5].map((week) =>
        stat({
          playerId: `rb-${pIdx}`,
          playerDisplayName: `Runner ${pIdx}`,
          position: 'RB',
          team: 'BUF',
          week,
          rushingYards: pIdx === 0 ? 300 + week * 10 : 50 + pIdx * 5 + week * 2,
        }),
      ),
    ).flat();

    const sleeper = {
      getNflState: vi.fn(async () => ({ season: '2025', season_type: 'regular', week: 6 })),
      getLeague: vi.fn(async () => league({ season: '2025' })),
      findPlayers: vi.fn(async (name: string) => [
        {
          full_name: name,
          player_id: name === 'Runner 0' ? 'rb-0' : 'rb-1',
          position: 'RB',
          fantasy_positions: ['RB', 'WR'],
          team: 'BUF',
          status: 'Active',
          active: true,
        },
      ]),
    } as unknown as SleeperClient;

    const nflverse = {
      getPlayerWeeklyStats: vi.fn(async ({ playerName }: { playerName?: string }) => {
        if (playerName) {
          return positionRows.filter((row) => row.playerDisplayName === playerName);
        }
        return positionRows;
      }),
      getSchedule: vi.fn(async () => [
        game({ season: 2025, week: 6, gameDate: '2099-10-12', roof: 'dome' }),
      ]),
    } as unknown as NflverseClient;

    const scoreSpy = vi.spyOn(playerProjection, 'scorePlayerWeek');
    const service = new PlayerProjectionService(sleeper, nflverse, {} as WeatherClient, false);

    const first = await service.project({
      leagueId: '123456',
      playerName: 'Runner 0',
      season: 2025,
      week: 6,
    });
    const callsAfterFirst = scoreSpy.mock.calls.length;

    const second = await service.project({
      leagueId: '123456',
      playerName: 'Runner 1',
      season: 2025,
      week: 6,
    });
    const callsAfterSecond = scoreSpy.mock.calls.length;

    expect(first.interval.method).toBe('rolling-residual');
    expect(second.interval.method).toBe('rolling-residual');
    expect(first.player.fantasy_positions).toEqual(['RB', 'WR']);
    // Second projection only scores Runner 1's 5 weekly rows + opponent adjustment rows, without rescoring 60 position rows for prior/residuals
    expect(callsAfterSecond - callsAfterFirst).toBeLessThan(callsAfterFirst);
    scoreSpy.mockRestore();

    // Verify projections and pooled residual intervals are 100% order-independent across batch orderings
    const reverseService = new PlayerProjectionService(sleeper, nflverse, {} as WeatherClient, false);
    const reverseSecond = await reverseService.project({
      leagueId: '123456',
      playerName: 'Runner 1',
      season: 2025,
      week: 6,
    });
    const reverseFirst = await reverseService.project({
      leagueId: '123456',
      playerName: 'Runner 0',
      season: 2025,
      week: 6,
    });
    expect(first).toEqual(reverseFirst);
    expect(second).toEqual(reverseSecond);
  });

  it('strips trailing defense suffixes in linear time even on long whitespace inputs', async () => {
    expect(stripTrailingDefenseSuffix('Buffalo Bills D/ST')).toBe('Buffalo Bills');
    expect(stripTrailingDefenseSuffix('Buffalo Bills   DST')).toBe('Buffalo Bills');
    expect(stripTrailingDefenseSuffix('Buffalo Bills DEF')).toBe('Buffalo Bills');
    expect(stripTrailingDefenseSuffix('Buffalo Bills defense')).toBe('Buffalo Bills');
    expect(stripTrailingDefenseSuffix('Buffalo Bills D/ST ')).toBe('Buffalo Bills D/ST ');
    expect(stripTrailingDefenseSuffix('abcdef')).toBe('abcdef');
    expect(stripTrailingDefenseSuffix('defense')).toBe('defense');

    const longUnmatched = `Buffalo Bills${' '.repeat(50_000)}X`;
    const longMatched = `Buffalo Bills${' '.repeat(50_000)}D/ST`;
    const startedAt = performance.now();
    expect(stripTrailingDefenseSuffix(longUnmatched)).toBe(longUnmatched);
    expect(stripTrailingDefenseSuffix(longMatched)).toBe('Buffalo Bills');

    const defenseWeek = {
      team: 'BUF',
      week: 1,
      season: 2026,
      gameId: 'BUF-1',
      opponent: 'MIA',
      stats: { pts_allow: 14, yds_allow: 260, sack: 3, int: 1, def_td: 0, def_st_td: 0 },
    };
    const sleeper = {
      getNflState: vi.fn(async () => ({ season: '2026', season_type: 'regular', week: 2 })),
      getLeague: vi.fn(async () => league({ season: '2026', scoring_settings: { sack: 1 } })),
    } as unknown as SleeperClient;
    const nflverse = {
      getDefenseData: vi.fn(async () => ({ weeks: [defenseWeek], specialTeams: {} })),
      getSchedule: vi.fn(async () => [
        game({ season: 2026, week: 2, gameDate: '2099-09-10' }),
      ]),
    } as unknown as NflverseClient;
    const service = new PlayerProjectionService(sleeper, nflverse, {} as WeatherClient, false);
    const projection = await service.project({
      leagueId: '123',
      playerName: `Buffalo Bills${' '.repeat(25_000)}D/ST`,
      season: 2026,
      week: 2,
    });
    expect(projection.player).toMatchObject({ position: 'DEF', team: 'BUF' });
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});
