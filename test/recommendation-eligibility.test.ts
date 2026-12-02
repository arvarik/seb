import { describe, expect, it } from 'vitest';

import {
  answerWithholdsOrClarifies,
  buildFreeformRecommendationEvidence,
  buildRecommendationEvidence,
  buildRecommendationRecoveryPrompt,
  enforceFreeformRecommendation,
  enforceRecommendationEligibility,
  questionRequestsRecommendation,
  recommendationContextQuestion,
  type RecommendationEvidence,
  type RecommendationToolResult,
} from '../src/analysis/recommendation-eligibility.js';
import type { FantasyAnalysis } from '../src/analysis/output.js';
import type { DataSourceRecord } from '../src/sources.js';

describe('recommendation eligibility', () => {
  it.each(['please try again', 'Retry.', 'try that again please'])('keeps recommendation checks for %s', (retry) => {
    expect(recommendationContextQuestion(retry, 'Should I start Aaron Smith?')).toBe('Should I start Aaron Smith?');
    expect(recommendationContextQuestion(retry, 'What is the weather?')).toBe('What is the weather?');
    expect(recommendationContextQuestion(retry)).toBe(retry);
  });
  it('detects action requests without classifying a factual lookup', () => {
    expect(questionRequestsRecommendation('Should I start Example Player?')).toBe(true);
    expect(questionRequestsRecommendation('Rank my waiver targets.')).toBe(true);
    expect(questionRequestsRecommendation('Would you trade Player A for Player B?')).toBe(true);
    expect(questionRequestsRecommendation('Show Example Player statistics.')).toBe(false);
    expect(questionRequestsRecommendation('When is my trade deadline?')).toBe(false);
    expect(questionRequestsRecommendation('When does the NFL season start?')).toBe(false);
    expect(questionRequestsRecommendation('Show my waiver rules.')).toBe(false);
  });

  it.each([
    'Do I start Player A?',
    'Is Player A worth adding?',
    'Which player should start?',
    'Can I drop Player A?',
    'Player A or Player B this week?',
  ])('detects the common decision wording: %s', (question) => {
    expect(questionRequestsRecommendation(question)).toBe(true);
  });

  it('keeps the recommendation gate for a direct comparison follow-up', () => {
    const question = recommendationContextQuestion(
      'What about Player B instead?',
      'Should I start Player A?',
    );

    expect(questionRequestsRecommendation(question)).toBe(true);
    expect(recommendationContextQuestion(
      'Show the Week 4 schedule.',
      'Should I start Player A?',
    )).toBe('Show the Week 4 schedule.');
  });

  it('replaces an unsafe freeform recommendation before display', () => {
    const evidenceResult = buildFreeformRecommendationEvidence({
      question: 'Should I start Example Player?',
      sources: [],
      toolResults: [],
    });
    const result = enforceFreeformRecommendation(
      'Start Example Player with high confidence.',
      evidenceResult,
    );

    expect(result.eligibility.outcome).toBe('blocked');
    expect(result.answer).toContain('Decision unavailable');
    expect(result.answer).not.toContain('Start Example Player with high confidence');
  });

  it('allows a player action with fresh identity, injury, news, and scoring evidence', () => {
    const analysis = exampleAnalysis();
    const sources = [directSource(), webSource()];
    const toolResults: RecommendationToolResult[] = [
      {
        toolName: 'findPlayers',
        output: [{
          playerId: 'player-1',
          name: 'Example Player',
          injuryStatus: null,
          practiceParticipation: 'Full',
        }],
      },
      {
        input: { query: 'Example Player injury' },
        toolName: 'searchCurrentNews',
        output: { result: 'Example Player has no reported injury.' },
      },
      {
        toolName: 'getLeagueOverview',
        output: { league: { scoring_settings: { rec: 1 } } },
      },
    ];

    const evidence = buildRecommendationEvidence({
      analysis,
      question: 'Should I add Example Player in my league?',
      sources,
      toolResults,
    });
    const result = enforceRecommendationEligibility(analysis, evidence);

    expect(evidence).toEqual({
      currentEvidence: 'fresh',
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
      projection: 'not-required',
    });
    expect(result.eligibility).toEqual({ outcome: 'allowed', reasons: [] });
    expect(result.analysis).toEqual(analysis);
    expect(result.analysis).not.toBe(analysis);
  });

  it('accepts current first-class news without a Google result', () => {
    const analysis = exampleAnalysis();
    const evidence = buildRecommendationEvidence({
      analysis,
      question: 'Should I add Example Player in my league?',
      sources: [directSource(), firstClassNewsSource()],
      toolResults: [
        {
          toolName: 'findPlayers',
          output: [{
            injuryStatus: null,
            name: 'Example Player',
            playerId: 'player-1',
            practiceParticipation: 'Full',
          }],
        },
        {
          toolName: 'searchFirstClassNews',
          output: {
            articles: [{
              publishedAt: '2026-08-21T12:00:00.000Z',
              stale: false,
              title: 'Example Player returns to practice',
            }],
          },
        },
        {
          toolName: 'getLeagueOverview',
          output: { league: { scoring_settings: { rec: 1 } } },
        },
      ],
    });

    expect(evidence.injury).toBe('present');
    expect(enforceRecommendationEligibility(analysis, evidence).eligibility.outcome)
      .toBe('allowed');
  });

  it.each([
    ['missing current evidence', evidence({ currentEvidence: 'missing' }), 'No current source'],
    ['stale current evidence', evidence({ currentEvidence: 'stale' }), 'source data is stale'],
    ['an ambiguous player', evidence({ identity: 'ambiguous' }), 'identity is ambiguous'],
    ['a missing player identity', evidence({ identity: 'missing' }), 'identity is not resolved'],
    ['missing injury evidence', evidence({ injury: 'missing' }), 'injury evidence is missing'],
    ['missing league scoring', evidence({ leagueScoring: 'missing' }), 'scoring settings are missing'],
    ['an ineligible projection', evidence({ projection: 'ineligible' }), 'deterministic recommendation rules'],
  ])('blocks a recommendation with %s', (_label, recommendationEvidence, reason) => {
    const result = enforceRecommendationEligibility(
      exampleAnalysis(),
      recommendationEvidence,
    );

    expect(result.eligibility.outcome).toBe('blocked');
    expect(result.eligibility.reasons.join(' ')).toContain(reason);
    expect(result.analysis.recommendation).toBeNull();
    expect(result.analysis.confidence.level).toBe('low');
    expect(result.analysis.confidence.score).toBeLessThanOrEqual(0.39);
    expect(result.analysis.limitations.at(-1)).toContain(
      'Seb withheld the recommendation:',
    );
  });

  it('downgrades a recommendation when fresh evidence has stale supplements', () => {
    const result = enforceRecommendationEligibility(
      exampleAnalysis(),
      evidence({ currentEvidence: 'mixed' }),
    );

    expect(result.eligibility.outcome).toBe('downgraded');
    expect(result.analysis.recommendation).not.toBeNull();
    expect(result.analysis.confidence).toMatchObject({
      level: 'medium',
      score: 0.69,
    });
    expect(result.analysis.limitations.at(-1)).toContain('supporting data is stale');
  });

  it('reports no gate action when the model gives no recommendation', () => {
    const analysis = { ...exampleAnalysis(), recommendation: null };
    const result = enforceRecommendationEligibility(
      analysis,
      evidence({ currentEvidence: 'missing' }),
    );

    expect(result.eligibility).toEqual({ outcome: 'not-applicable', reasons: [] });
    expect(result.analysis.recommendation).toBeNull();
  });

  it('detects ambiguous player matches without reading the model response', () => {
    const evidenceResult = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I start Alex Smith in my league?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'findPlayers',
          output: [
            { playerId: 'one', injuryStatus: null },
            { playerId: 'two', injuryStatus: null },
          ],
        },
        { toolName: 'searchCurrentNews', output: {} },
        {
          toolName: 'getLeagueOverview',
          output: { league: { scoring_settings: { rec: 1 } } },
        },
      ],
    });

    expect(evidenceResult.identity).toBe('ambiguous');
  });

  it('accepts an explicit resolution after a broad player search', () => {
    const evidenceResult = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I start Alex Smith in my league?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'findPlayers',
          output: [
            { playerId: 'one', injuryStatus: null },
            { playerId: 'two', injuryStatus: null },
          ],
        },
        {
          input: { name: 'Alex Smith' },
          toolName: 'resolvePlayerIdentity',
          output: { resolution: { status: 'resolved', identity: { canonicalId: 'one' } } },
        },
        {
          input: { query: 'Alex Smith injury' },
          toolName: 'searchCurrentNews',
          output: { result: 'Alex Smith is active.' },
        },
        {
          toolName: 'getLeagueOverview',
          output: { league: { scoring_settings: { rec: 1 } } },
        },
      ],
    });

    expect(evidenceResult.identity).toBe('resolved');
  });

  it('uses a scoring-aware projection as identity, status, and scoring evidence', () => {
    const evidenceResult = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I start Example Player in my league?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'projectPlayer',
          output: {
            player: { playerId: 'player-1', name: 'Example Player' },
            limitations: ['The Sleeper injury field is not an official injury report.'],
            recommendationEligible: true,
            scoring: { usedSettings: ['rec', 'rec_yd'], ignoredSettings: [] },
          },
        },
        {
          input: { query: 'Example Player injury' },
          toolName: 'searchCurrentNews',
          output: { result: 'Example Player is active.' },
        },
      ],
    });

    expect(evidenceResult).toEqual({
      currentEvidence: 'fresh',
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
      projection: 'eligible',
    });
  });

  it.each([
    [
      'waiver',
      'rankWaiverTargets',
      {
        methodology: { scoringKeysIgnored: [], scoringKeysUsed: ['rec', 'rec_yd'] },
        targets: [{
          player: {
            injuryStatus: null,
            name: 'Waiver Player',
            playerId: 'waiver-1',
          },
        }],
      },
      'Waiver Player',
    ],
    [
      'trade',
      'analyzeTradeImpact',
      {
        give: {
          players: [{ injuryStatus: null, name: 'Give Player', playerId: 'give-1' }],
        },
        receive: {
          players: [{ injuryStatus: null, name: 'Receive Player', playerId: 'receive-1' }],
        },
        scoring: { ignoredSettings: [], usedSettings: ['rec', 'rec_yd'] },
      },
      'Give Player Receive Player',
    ],
  ])('uses %s analysis as identity, status, and scoring evidence', (
    _label,
    toolName,
    output,
    newsSubject,
  ) => {
    const evidenceResult = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'What fantasy action should I take in this league?',
      sources: [directSource(), webSource()],
      toolResults: [
        { toolName, output },
        {
          input: { query: `${newsSubject} injury news` },
          toolName: 'searchCurrentNews',
          output: { result: `${newsSubject} status report` },
        },
      ],
    });

    expect(evidenceResult).toEqual({
      currentEvidence: 'fresh',
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
      projection: 'not-required',
    });
  });

  it('treats stale-if-error data as mixed only when fresh evidence also exists', () => {
    const mixed = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Which roster should I favor in this fantasy matchup?',
      sources: [directSource(), { ...directSource(), id: 'stale', cacheOutcome: 'stale-if-error' }],
      toolResults: [{ toolName: 'predictMatchup', output: { favoredRosterId: 4 } }],
    });
    const stale = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Which roster should I favor in this fantasy matchup?',
      sources: [{ ...directSource(), cacheOutcome: 'stale-if-error' }],
      toolResults: [{ toolName: 'predictMatchup', output: { favoredRosterId: 4 } }],
    });

    expect(mixed.currentEvidence).toBe('mixed');
    expect(stale.currentEvidence).toBe('stale');
  });

  it('rejects evidence for an unrelated player and league', () => {
    const evidenceResult = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I start Patrick Mahomes in league 123456?',
      sources: [directSource(), firstClassNewsSource()],
      toolResults: [
        {
          input: { query: 'Aaron Rodgers' },
          output: [{
            injuryStatus: null,
            name: 'Aaron Rodgers',
            playerId: 'rodgers',
          }],
          toolName: 'findPlayers',
        },
        {
          input: { query: 'Aaron Rodgers injury' },
          output: {
            articles: [{
              publishedAt: '2026-08-21T12:00:00.000Z',
              stale: false,
              title: 'Aaron Rodgers practice report',
            }],
          },
          toolName: 'searchFirstClassNews',
        },
        {
          input: { leagueId: '999999' },
          output: {
            league: { league_id: '999999', scoring_settings: { rec: 1 } },
          },
          toolName: 'getLeagueOverview',
        },
      ],
    });

    expect(evidenceResult).toMatchObject({
      identity: 'missing',
      injury: 'missing',
      leagueScoring: 'missing',
      projection: 'ineligible',
    });
    expect(enforceRecommendationEligibility(exampleAnalysis(), evidenceResult).eligibility.outcome)
      .toBe('blocked');
  });

  it('does not accept automatic source refreshes without research tools', () => {
    const result = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Which player should I start in my league?',
      sources: [directSource()],
      toolResults: [],
    });

    expect(result.currentEvidence).toBe('missing');
    expect(result.identity).toBe('missing');
    expect(result.injury).toBe('missing');
    expect(result.leagueScoring).toBe('missing');
    expect(result.projection).toBe('ineligible');
  });

  it('rejects cyclic and deeply nested tool output without recursion failure', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let deep: Record<string, unknown> = {};
    for (let depth = 0; depth < 200; depth += 1) deep = { next: deep };
    cyclic.deep = deep;

    const result = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I start Example Player in league 123456?',
      sources: [directSource()],
      toolResults: [
        { toolName: 'findPlayers', output: cyclic },
        { toolName: 'getLeagueOverview', output: cyclic },
        { toolName: 'resolvePlayerIdentity', output: cyclic },
      ],
    });

    expect(result).toMatchObject({
      identity: 'missing',
      injury: 'missing',
      leagueScoring: 'missing',
    });
  });
});

function evidence(
  overrides: Partial<RecommendationEvidence> = {},
): RecommendationEvidence {
  return {
    currentEvidence: 'fresh',
    identity: 'resolved',
    injury: 'present',
    leagueScoring: 'present',
    projection: 'not-required',
    ...overrides,
  };
}

function exampleAnalysis(): FantasyAnalysis {
  return {
    schemaVersion: 1,
    kind: 'player',
    subject: 'Example Player',
    summary: 'The player has the stronger recent role.',
    recommendation: {
      action: 'Start Example Player.',
      rationale: 'The player has more recent opportunities.',
    },
    confidence: {
      level: 'high',
      score: 0.85,
      rationale: 'Several data points support the recommendation.',
    },
    metrics: [],
    strengths: [],
    weaknesses: [],
    risks: [],
    assumptions: [],
    limitations: [],
  };
}

function directSource(): DataSourceRecord {
  return {
    accessedAt: '2026-08-21T12:00:00.000Z',
    cacheOutcome: 'source-updated',
    id: 'sleeper-player',
    label: 'Sleeper read-only API',
    retrievedAt: '2026-08-21T12:00:00.000Z',
    url: 'https://api.sleeper.app/v1/players/nfl',
  };
}

function webSource(): DataSourceRecord {
  return {
    accessedAt: '2026-08-21T12:00:00.000Z',
    id: 'web:news-1',
    label: 'Team injury report',
    url: 'https://example.com/injury-report',
  };
}

function firstClassNewsSource(): DataSourceRecord {
  return {
    accessedAt: '2026-08-21T12:00:00.000Z',
    cacheOutcome: 'source-updated',
    id: 'news-article:team-ne:https://example.com/news/report',
    label: 'New England Patriots News: Practice report',
    retrievedAt: '2026-08-21T12:00:00.000Z',
    url: 'https://example.com/news/report',
  };
}

describe('comparison evidence for every player', () => {
  const projections = ['Aaron Smith', 'Brian Smith'].map((name, index) => ({ player: { name, playerId: `p${index}` },
    league: { leagueId: '123456' }, limitations: [], scoring: { usedSettings: ['rec'], ignoredSettings: [] }, recommendationEligible: true }));
  const comparison = { toolName: 'compareStartSit', input: { leagueId: '123456', playerNames: ['Aaron Smith', 'Brian Smith'] },
    output: { projections, recommendationEligible: true } };
  const build = (news: string, result = comparison) => buildRecommendationEvidence({ analysis: exampleAnalysis(),
    question: 'Should I start Aaron Smith or Brian Smith in league 123456?', sources: [directSource(), webSource()],
    toolResults: [result, { toolName: 'searchCurrentNews', output: { result: news } }] });
  it('requires current reporting for both players even when they share a last name', () => {
    expect(build('Aaron Smith is healthy.').injury).toBe('missing');
    expect(build('Aaron Smith and Brian Smith are healthy.').injury).toBe('present');
  });
  it('blocks an incomplete comparison result', () => {
    expect(build('Aaron Smith and Brian Smith are healthy.', { ...comparison, output: { ...comparison.output, projections: [projections[0]!] } }).projection).toBe('ineligible');
  });
  it('preserves a failed comparison slot check', () => {
    expect(build('Aaron Smith and Brian Smith are healthy.', { ...comparison, output: { ...comparison.output, recommendationEligible: false } }).projection).toBe('ineligible');
  });
  it.each(['complete', 'missing', 'duplicate', 'unavailable'] as const)('validates %s batch projection evidence', (state) => {
    const results = projections.map((projection) => ({ playerName: projection.player.name, status: 'projected', projection }));
    if (state === 'missing') results.pop();
    if (state === 'duplicate') results[1] = results[0]!;
    if (state === 'unavailable') results[1]!.status = 'unavailable';
    const evidence = buildRecommendationEvidence({ analysis: exampleAnalysis(),
      question: 'Should I start Aaron Smith or Brian Smith in league 123456?', sources: [directSource(), webSource()],
      toolResults: [{ toolName: 'projectPlayers', input: comparison.input, output: { results } },
        { toolName: 'searchCurrentNews', output: { result: 'Aaron Smith and Brian Smith are healthy.' } }] });
    expect(evidence.projection).toBe(state === 'complete' ? 'eligible' : 'ineligible');
    if (state === 'complete') expect(evidence.leagueScoring).toBe('present');
  });
});

it('requires evidence for a second player in an explicit starter comparison', () => {
  const result = buildRecommendationEvidence({ analysis: exampleAnalysis(), question: 'Should I start Aaron Smith or Brian Smith?', sources: [directSource(), webSource()],
    toolResults: [{ toolName: 'projectPlayer', input: { playerName: 'Aaron Smith' }, output: {
      player: { name: 'Aaron Smith', playerId: 'p1' }, recommendationEligible: true, limitations: [],
      scoring: { usedSettings: ['rec'], ignoredSettings: [] },
    } }, { toolName: 'searchCurrentNews', output: { result: 'Aaron Smith is healthy.' } }] });
  expect(result.projection).toBe('ineligible');
});

it('matches player initials across punctuation differences in current news', () => {
  const result = buildRecommendationEvidence({ analysis: exampleAnalysis(), question: 'Should I start A.J. Brown?', sources: [directSource(), webSource()],
    toolResults: [{ toolName: 'projectPlayer', input: { playerName: 'A.J. Brown' }, output: {
      player: { name: 'A.J. Brown', playerId: 'p1' }, recommendationEligible: true, limitations: [],
      scoring: { usedSettings: ['rec'], ignoredSettings: [] },
    } }, { toolName: 'searchCurrentNews', output: { result: 'AJ Brown is healthy.' } }] });
  expect(result.injury).toBe('present');
});

it('filters roster and waiver tool subjects to players named in the question and accepts projectLeagueMatchup scoring', () => {
  const result = buildRecommendationEvidence({ analysis: exampleAnalysis(),
    question: 'Should I add Waiver Target and drop Aaron Smith in league 123456?',
    sources: [directSource(), webSource()],
    toolResults: [
      { toolName: 'getRosterPlayers', output: { missingPlayerIds: [], players: [
        { playerId: 'p1', name: 'Aaron Smith', injuryStatus: null },
        { playerId: 'p2', name: 'Unmentioned Bench Player', injuryStatus: null },
      ] } },
      { toolName: 'rankWaiverTargets', output: { methodology: { scoringKeysUsed: ['rec'], scoringKeysIgnored: [] }, targets: [
        { player: { playerId: 'w1', name: 'Waiver Target', injuryStatus: null } },
        { player: { playerId: 'w2', name: 'Unmentioned Waiver Player', injuryStatus: null } },
      ] } },
      { toolName: 'projectLeagueMatchup', output: { league: { id: '123456', name: 'Test' }, rosters: [{ rosterId: 1, ignoredSettings: [] }] } },
      { toolName: 'searchCurrentNews', output: { result: 'Waiver Target and Aaron Smith are active.' } },
    ] });
  expect(result).toMatchObject({ identity: 'resolved', injury: 'present', leagueScoring: 'present' });
});

it('requires news coverage for all listed candidates on open-ended waiver questions', () => {
  const targetsOutput = {
    leagueId: '123456',
    methodology: { scoringKeysUsed: ['rec'], scoringKeysIgnored: [] },
    targets: [
      { player: { playerId: 'w1', name: 'Top Target', injuryStatus: null } },
      { player: { playerId: 'w2', name: 'Other Candidate', injuryStatus: null } },
    ],
  };
  const partialNews = buildRecommendationEvidence({
    analysis: exampleAnalysis(),
    question: 'Who should I claim off waivers this week in league 123456?',
    sources: [directSource(), webSource()],
    toolResults: [
      { toolName: 'rankWaiverTargets', output: targetsOutput },
      {
        input: { query: 'Top Target injury status' },
        toolName: 'searchCurrentNews',
        output: { result: 'Top Target practiced in full.' },
      },
    ],
  });
  expect(partialNews).toMatchObject({ identity: 'resolved', injury: 'missing', leagueScoring: 'present' });

  const fullNews = buildRecommendationEvidence({
    analysis: exampleAnalysis(),
    question: 'Who should I claim off waivers this week in league 123456?',
    sources: [directSource(), webSource()],
    toolResults: [
      { toolName: 'rankWaiverTargets', output: targetsOutput },
      {
        input: { query: 'Waiver targets injury status' },
        toolName: 'searchCurrentNews',
        output: { result: 'Top Target and Other Candidate practiced in full.' },
      },
    ],
  });
  expect(fullNews).toMatchObject({ identity: 'resolved', injury: 'present', leagueScoring: 'present' });
});

it('passes clarifying questions through, skips opponent/process/hindsight prompts, and handles zero-headline first-class news + D/ST matching', () => {
  expect(questionRequestsRecommendation('ok my opponent in judgment labs set their lineup, how am I looking?')).toBe(false);
  expect(questionRequestsRecommendation('I guess can we start this proicess?')).toBe(false);
  expect(questionRequestsRecommendation('Should I have started Aaron Smith last week?')).toBe(false);
  expect(recommendationContextQuestion('When does he play?', 'Should I start Aaron Smith?', 'Aaron Smith')).toBe('When does he play?');
  expect(recommendationContextQuestion('Should I start him?', 'How is Aaron Smith looking?', 'Aaron Smith')).toContain('Aaron Smith');

  const clarification = enforceFreeformRecommendation(
    'You have two active Sleeper leagues right now — which league would you like Week 8 lineup recommendations for?',
    {
      currentEvidence: 'missing',
      identity: 'missing',
      injury: 'missing',
      leagueScoring: 'missing',
      projection: 'not-required',
    },
  );
  expect(clarification.eligibility.outcome).toBe('not-applicable');
  expect(clarification.answer).toContain('which league would you like');
  expect(clarification.answer).not.toContain('Decision unavailable');

  const quietNews = buildRecommendationEvidence({
    analysis: exampleAnalysis(),
    question: 'Should I start Seattle D/ST in league 111 or league 222?',
    sources: [
      directSource(),
      {
        accessedAt: '2026-08-29T18:00:00.000Z',
        cacheOutcome: 'source-updated',
        id: 'news-source:espn-nfl',
        label: 'ESPN NFL',
        url: 'https://www.espn.com/espn/rss/nfl/news',
      },
    ],
    toolResults: [
      {
        input: { leagueId: '111', playerName: 'Seattle D/ST' },
        toolName: 'projectPlayer',
        output: {
          league: { leagueId: '111', name: 'League One' },
          limitations: [],
          player: { name: 'Seattle Seahawks', playerId: 'SEA' },
          recommendationEligible: true,
          scoring: { ignoredSettings: [], usedSettings: ['sack'] },
        },
      },
      {
        input: { leagueId: '222', playerName: 'Seattle D/ST' },
        toolName: 'projectPlayer',
        output: {
          league: { leagueId: '222', name: 'League Two' },
          limitations: [],
          player: { name: 'Seattle Seahawks', playerId: 'SEA' },
          recommendationEligible: true,
          scoring: { ignoredSettings: [], usedSettings: ['sack'] },
        },
      },
      {
        input: { query: 'Seattle Seahawks defense injury status' },
        toolName: 'searchFirstClassNews',
        output: {
          articles: [],
          coverage: { successfulSourceCount: 4 },
        },
      },
    ],
  });
  expect(quietNews).toEqual({
    currentEvidence: 'fresh',
    identity: 'resolved',
    injury: 'present',
    leagueScoring: 'present',
    projection: 'eligible',
  });
  expect(buildRecommendationRecoveryPrompt({
    blockedAnswer: 'Start Aaron Smith.',
    question: 'Should I start Aaron Smith?',
    reasons: ['No current source supports this action.'],
  })).toContain('Automatically gather the missing evidence now');
});

describe('dogfood edge cases: bye comparisons, proactive streamers, unfound foils, waivers, and non-Sleeper leagues', () => {
  it('allows compareStartSit with a valid slot when active starter faces bye-week options alongside supplemental optimizeRosterLineup', () => {
    const evidence = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'What about my FLEX in that same league — Romeo Doubs, Woody Marks, or Isaiah Likely for Week 8?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'compareStartSit',
          input: { leagueId: '123456', playerNames: ['Romeo Doubs', 'Woody Marks', 'Isaiah Likely'], slot: 'FLEX' },
          output: {
            slot: 'FLEX',
            recommendationEligible: false,
            projections: [
              {
                player: { name: 'Romeo Doubs', playerId: 'p1', position: 'WR' },
                league: { leagueId: '123456' },
                games: 7,
                opponent: 'JAC',
                scoreScope: 'weekly-estimate',
                recommendationEligible: true,
                limitations: [],
                scoring: { usedSettings: ['rec'], ignoredSettings: [] },
              },
              {
                player: { name: 'Woody Marks', playerId: 'p2', position: 'RB' },
                league: { leagueId: '123456' },
                games: 7,
                opponent: null,
                scoreScope: 'historical-baseline',
                recommendationEligible: false,
                limitations: [],
                scoring: { usedSettings: ['rec'], ignoredSettings: [] },
              },
              {
                player: { name: 'Isaiah Likely', playerId: 'p3', position: 'TE' },
                league: { leagueId: '123456' },
                games: 7,
                opponent: null,
                scoreScope: 'historical-baseline',
                recommendationEligible: false,
                limitations: [],
                scoring: { usedSettings: ['rec'], ignoredSettings: [] },
              },
            ],
          },
        },
        {
          toolName: 'optimizeRosterLineup',
          input: { leagueId: '123456', rosterId: 1 },
          output: { league: { id: '123456' }, recommendationEligible: false, projections: [] },
        },
        {
          toolName: 'searchCurrentNews',
          output: { result: 'Romeo Doubs is active while Woody Marks and Isaiah Likely are on Week 8 bye.' },
        },
      ],
    });
    expect(evidence).toEqual({
      currentEvidence: 'fresh',
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
      projection: 'eligible',
    });
  });

  it('does not block hold-or-stream D/ST and kicker prompts when unnamed waiver alternatives are also projected', () => {
    const evidence = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I hold Cleveland Browns D/ST and Will Reichard for Week 8 in league 123456, or stream someone off waivers?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'projectPlayers',
          input: { leagueId: '123456', playerNames: ['Cleveland Browns', 'Will Reichard', 'Tyler Bass'] },
          output: {
            results: [
              {
                playerName: 'Cleveland Browns',
                status: 'projected',
                projection: {
                  player: { name: 'Cleveland Browns D/ST', playerId: 'CLE', position: 'DEF' },
                  league: { leagueId: '123456' },
                  recommendationEligible: true,
                  limitations: [],
                  scoring: { usedSettings: ['sack'], ignoredSettings: [] },
                },
              },
              {
                playerName: 'Will Reichard',
                status: 'projected',
                projection: {
                  player: { name: 'Will Reichard', playerId: 'k1', position: 'K' },
                  league: { leagueId: '123456' },
                  recommendationEligible: true,
                  limitations: [],
                  scoring: { usedSettings: ['fgm_30_39'], ignoredSettings: [] },
                },
              },
              {
                playerName: 'Tyler Bass',
                status: 'projected',
                projection: {
                  player: { name: 'Tyler Bass', playerId: 'k2', position: 'K' },
                  league: { leagueId: '123456' },
                  recommendationEligible: true,
                  limitations: [],
                  scoring: { usedSettings: ['fgm_30_39'], ignoredSettings: [] },
                },
              },
            ],
          },
        },
        {
          toolName: 'searchCurrentNews',
          output: { result: 'Cleveland Browns defense and Will Reichard are healthy for Week 8.' },
        },
      ],
    });
    expect(evidence).toMatchObject({
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
      projection: 'eligible',
    });
  });

  it('handles stale articles in zero-headline checks and scopes open-ended waiver targets by requested positions', () => {
    const evidence = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Rank the top 5 wide receiver and tight end waiver targets for Week 8 in league 123456 and tell me who to claim first.',
      sources: [
        directSource(),
        {
          accessedAt: '2026-10-28T18:00:00.000Z',
          cacheOutcome: 'source-updated',
          id: 'news-source:espn-nfl',
          label: 'ESPN NFL',
          url: 'https://www.espn.com/espn/rss/nfl/news',
        },
      ],
      toolResults: [
        {
          toolName: 'rankWaiverTargets',
          output: {
            leagueId: '123456',
            methodology: { scoringKeysUsed: ['rec'], scoringKeysIgnored: [] },
            targets: [
              { player: { playerId: 'rb1', name: 'Tyjae Spears', position: 'RB', injuryStatus: null } },
              { player: { playerId: 'wr1', name: 'Darnell Mooney', position: 'WR', injuryStatus: null } },
              { player: { playerId: 'te1', name: 'Tucker Kraft', position: 'TE', injuryStatus: null } },
              { player: { playerId: 'wr2', name: 'Xavier Legette', position: 'WR', injuryStatus: null } },
              { player: { playerId: 'wr3', name: 'Josh Downs', position: 'WR', injuryStatus: null } },
            ],
          },
        },
        {
          toolName: 'getTrendingPlayers',
          output: {
            players: Array.from({ length: 10 }, (_, idx) => ({
              player: { playerId: `tr-${idx}`, name: `Trending Candidate ${idx}`, position: 'RB', injuryStatus: null },
            })),
          },
        },
        {
          toolName: 'searchFirstClassNews',
          input: { query: 'Darnell Mooney Tucker Kraft Xavier Legette injury status' },
          output: {
            coverage: { successfulSourceCount: 3 },
            articles: [
              { stale: true, publishedAt: '2026-09-01T00:00:00.000Z', title: 'Darnell Mooney preseason note' },
            ],
          },
        },
      ],
    });
    expect(evidence).toMatchObject({
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
    });
  });

  it('allows rejecting a verified nonexistent player foil and preserves natural slot-mismatch refusals', () => {
    const fakeFoil = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I drop Amon-Ra St. Brown to pick up Jaxson Vortex in league 123456?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'resolvePlayerIdentity',
          input: { name: 'Amon-Ra St. Brown' },
          output: { resolution: { status: 'resolved', identity: { canonicalId: 'arsb' } } },
        },
        {
          toolName: 'resolvePlayerIdentity',
          input: { name: 'Jaxson Vortex' },
          output: { resolution: { status: 'not-found' } },
        },
        {
          toolName: 'findPlayers',
          input: { query: 'Amon-Ra St. Brown' },
          output: [{ playerId: 'arsb', name: 'Amon-Ra St. Brown', injuryStatus: null }],
        },
        {
          toolName: 'findPlayers',
          input: { query: 'Jaxson Vortex' },
          output: [],
        },
        {
          toolName: 'getLeagueOverview',
          output: { league: { league_id: '123456', scoring_settings: { rec: 1 } } },
        },
        {
          toolName: 'searchCurrentNews',
          output: { result: 'Amon-Ra St. Brown practiced in full.' },
        },
      ],
    });
    expect(fakeFoil).toMatchObject({
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
    });

    const slotRefusal = enforceFreeformRecommendation(
      "**Summary:** I can't pick a winner among Tom Brady, Josh Allen, and Bijan Robinson because Game of Throws does not have a Superflex slot and Tom Brady is retired.",
      {
        currentEvidence: 'fresh',
        identity: 'missing',
        injury: 'missing',
        leagueScoring: 'present',
        projection: 'ineligible',
      },
    );
    expect(slotRefusal.eligibility.outcome).toBe('not-applicable');
    expect(slotRefusal.answer).not.toContain('Decision unavailable');
  });

  it('supports explicit non-Sleeper custom-scoring start/sit questions when nflverse stats and schedule are verified', () => {
    const nonSleeper = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'In a non-Sleeper 12-team 1.5 TE-Premium league, should I start Travis Kelce or George Kittle in Week 8?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'findPlayers',
          input: { query: 'Travis Kelce' },
          output: [{ playerId: 'kelce', name: 'Travis Kelce', injuryStatus: null }],
        },
        {
          toolName: 'findPlayers',
          input: { query: 'George Kittle' },
          output: [{ playerId: 'kittle', name: 'George Kittle', injuryStatus: null }],
        },
        {
          toolName: 'comparePlayerTrends',
          output: { players: [{ name: 'Travis Kelce' }, { name: 'George Kittle' }] },
        },
        {
          toolName: 'getNflSchedule',
          output: { season: 2026, week: 8, games: [{ gameId: '2026_08_KC_LV' }] },
        },
        {
          toolName: 'searchCurrentNews',
          output: { result: 'Travis Kelce and George Kittle are active for Week 8.' },
        },
      ],
    });
    expect(nonSleeper).toEqual({
      currentEvidence: 'fresh',
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'not-required',
      projection: 'eligible',
    });
  });

  it('rejects illegal slots, stale-only zero-headline feeds, hijacked fake-player verdicts, and empty non-Sleeper stats', () => {
    // 1. Illegal QB in FLEX compareStartSit or unsupported league slot must remain ineligible
    const illegalFlex = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Who should I start at FLEX in my lineup in league 123456: Romeo Doubs or Josh Allen?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'compareStartSit',
          input: { leagueId: '123456', playerNames: ['Romeo Doubs', 'Josh Allen'], slot: 'FLEX' },
          output: {
            slot: 'FLEX',
            recommendationEligible: false,
            projections: [
              {
                player: { name: 'Romeo Doubs', playerId: 'p1', position: 'WR' },
                league: { leagueId: '123456' },
                games: 7,
                opponent: 'JAC',
                scoreScope: 'weekly-estimate',
                recommendationEligible: true,
                limitations: [],
                scoring: { usedSettings: ['rec'], ignoredSettings: [] },
              },
              {
                player: { name: 'Josh Allen', playerId: 'qb1', position: 'QB' },
                league: { leagueId: '123456' },
                games: 7,
                opponent: 'SEA',
                scoreScope: 'weekly-estimate',
                recommendationEligible: true,
                limitations: [],
                scoring: { usedSettings: ['pass_td'], ignoredSettings: [] },
              },
            ],
          },
        },
        {
          toolName: 'searchCurrentNews',
          output: { result: 'Romeo Doubs and Josh Allen are active.' },
        },
      ],
    });
    expect(illegalFlex.projection).toBe('ineligible');

    // 2. Bye-week named kicker + active unnamed streamer requires streamer news and allows eligible stream
    const byeHoldOrStream = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I hold Will Reichard for Week 8 in league 123456, or stream someone off waivers?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'projectPlayers',
          input: { leagueId: '123456', playerNames: ['Will Reichard', 'Tyler Bass'] },
          output: {
            results: [
              {
                playerName: 'Will Reichard',
                status: 'projected',
                projection: {
                  player: { name: 'Will Reichard', playerId: 'k1', position: 'K' },
                  league: { leagueId: '123456' },
                  games: 7,
                  opponent: null,
                  scoreScope: 'historical-baseline',
                  recommendationEligible: false,
                  limitations: [],
                  scoring: { usedSettings: ['fgm_30_39'], ignoredSettings: [] },
                },
              },
              {
                playerName: 'Tyler Bass',
                status: 'projected',
                projection: {
                  player: { name: 'Tyler Bass', playerId: 'k2', position: 'K' },
                  league: { leagueId: '123456' },
                  games: 7,
                  opponent: 'SEA',
                  scoreScope: 'weekly-estimate',
                  recommendationEligible: true,
                  limitations: [],
                  scoring: { usedSettings: ['fgm_30_39'], ignoredSettings: [] },
                },
              },
            ],
          },
        },
        {
          toolName: 'searchCurrentNews',
          output: { result: 'Will Reichard is on bye while Tyler Bass is active for Week 8.' },
        },
      ],
    });
    expect(byeHoldOrStream).toMatchObject({ injury: 'present', projection: 'eligible' });

    // 3. Plural WRs/TEs waiver filter + 100%-failed stale-if-error news feed must report injury: 'missing'
    const allStaleZeroHeadline = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Rank top WRs and TEs on waivers for Week 8 in league 123456 and tell me who to claim.',
      sources: [
        directSource(),
        {
          accessedAt: '2026-10-28T18:00:00.000Z',
          cacheOutcome: 'source-updated',
          id: 'news-source:unrelated',
          label: 'NFL News',
          url: 'https://www.nfl.com/rss',
        },
      ],
      toolResults: [
        {
          toolName: 'rankWaiverTargets',
          output: {
            leagueId: '123456',
            methodology: { scoringKeysUsed: ['rec'], scoringKeysIgnored: [] },
            targets: [
              { player: { playerId: 'rb1', name: 'Tyjae Spears', position: 'RB', injuryStatus: null } },
              { player: { playerId: 'wr1', name: 'Darnell Mooney', position: 'WR', injuryStatus: null } },
            ],
          },
        },
        {
          toolName: 'searchFirstClassNews',
          input: { query: 'Darnell Mooney injury status' },
          output: {
            coverage: { selectedSourceCount: 2, successfulSourceCount: 2, failedSources: [{ id: 'a' }, { id: 'b' }] },
            articles: [],
          },
        },
      ],
    });
    expect(allStaleZeroHeadline.injury).toBe('missing');

    // 4. Positively recommending a verified nonexistent foil or sneaking a bulleted verdict past slot refusal is blocked
    const fakeFoilEvidence = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I drop Amon-Ra St. Brown to pick up Jaxson Vortex in league 123456?',
      sources: [directSource(), webSource()],
      toolResults: [
        { toolName: 'resolvePlayerIdentity', input: { name: 'Amon-Ra St. Brown' }, output: { resolution: { status: 'resolved', identity: { canonicalId: 'arsb' } } } },
        { toolName: 'resolvePlayerIdentity', input: { name: 'Jaxson Vortex' }, output: { resolution: { status: 'not-found' } } },
        { toolName: 'findPlayers', input: { query: 'Amon-Ra St. Brown' }, output: [{ playerId: 'arsb', name: 'Amon-Ra St. Brown', injuryStatus: null }] },
        { toolName: 'getLeagueOverview', output: { league: { league_id: '123456', scoring_settings: { rec: 1 } } } },
        { toolName: 'searchCurrentNews', output: { result: 'Amon-Ra St. Brown practiced in full.' } },
      ],
    });
    expect(enforceFreeformRecommendation('Keep Amon-Ra St. Brown and do not pick up Jaxson Vortex.', fakeFoilEvidence).eligibility.outcome).toBe('allowed');
    expect(enforceFreeformRecommendation('You should pick up Jaxson Vortex right away!', fakeFoilEvidence).eligibility.outcome).toBe('blocked');
    expect(enforceFreeformRecommendation(
      'Game of Throws does not have a Superflex slot.\n- **Start Josh Allen** at QB.',
      { currentEvidence: 'fresh', identity: 'missing', injury: 'missing', leagueScoring: 'present', projection: 'ineligible' },
    ).eligibility.outcome).toBe('blocked');
    expect(enforceFreeformRecommendation(
      'Game of Throws has no Superflex slot. Start Josh Allen at QB.',
      { currentEvidence: 'fresh', identity: 'missing', injury: 'missing', leagueScoring: 'present', projection: 'ineligible' },
    ).eligibility.outcome).toBe('blocked');

    // 5. Explicit non-Sleeper question with empty stats or schedule is ineligible
    const emptyNonSleeper = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'In a non-Sleeper 12-team league, should I start Travis Kelce or George Kittle in Week 8?',
      sources: [directSource(), webSource()],
      toolResults: [
        { toolName: 'findPlayers', input: { query: 'Travis Kelce' }, output: [{ playerId: 'kelce', name: 'Travis Kelce', injuryStatus: null }] },
        { toolName: 'findPlayers', input: { query: 'George Kittle' }, output: [{ playerId: 'kittle', name: 'George Kittle', injuryStatus: null }] },
        { toolName: 'comparePlayerTrends', output: { players: [{ name: 'Travis Kelce' }] } },
        { toolName: 'getNflSchedule', output: { season: 2026, week: 8, games: [] } },
        { toolName: 'searchCurrentNews', output: { result: 'Travis Kelce and George Kittle are active.' } },
      ],
    });
    expect(emptyNonSleeper.projection).toBe('ineligible');

    // 6. Open-ended rankWaiverTargets + getRosterPlayers ignores existing roster players for news checks
    const waiverWithRosterContext = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Rank the top 5 wide receiver and tight end waiver targets for Week 8 in Game of Throws and tell me who to claim first.',
      sources: [
        directSource(),
        {
          accessedAt: '2026-10-28T19:00:00.000Z',
          cacheOutcome: 'source-updated',
          id: 'news-source:team-buf',
          label: 'Buffalo Bills News',
          url: 'https://www.buffalobills.com/rss',
        },
      ],
      toolResults: [
        {
          toolName: 'getRosterPlayers',
          output: {
            league_id: '1389392984620953600',
            missingPlayerIds: [],
            players: [{ playerId: '3163', name: 'Jayden Daniels', position: 'QB', injuryStatus: null }],
          },
        },
        {
          toolName: 'rankWaiverTargets',
          output: {
            league: { leagueId: '1389392984620953600' },
            methodology: { scoringKeysUsed: ['rec'], scoringKeysIgnored: [] },
            targets: [
              { player: { playerId: 'wr1', name: 'Keon Coleman', position: 'WR', injuryStatus: null } },
            ],
          },
        },
        {
          toolName: 'searchFirstClassNews',
          input: { query: 'Keon Coleman Bills WR status injury Week 8' },
          output: {
            coverage: { selectedSourceCount: 3, successfulSourceCount: 3, failedSources: [] },
            articles: [],
          },
        },
      ],
    });
    expect(waiverWithRosterContext).toMatchObject({
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
      projection: 'not-required',
    });

    // 7. Teamless/inactive player (e.g. Tom Brady team: null) allows refusal + blocks positive endorsement
    const bradyEvidence = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I start Tom Brady in my Superflex slot in Judgment Labs for Week 8?',
      sources: [directSource()],
      toolResults: [
        {
          toolName: 'findPlayers',
          input: { query: 'Tom Brady' },
          output: [{ playerId: '167', name: 'Tom Brady', position: 'QB', team: null, active: true, injuryStatus: null }],
        },
        {
          toolName: 'getLeagueOverview',
          output: { league: { league_id: '1390394948242649088', scoring_settings: { pass_td: 4 } } },
        },
      ],
    });
    expect(
      enforceFreeformRecommendation(
        "## No. Tom Brady can't fill a Superflex slot\n\nJudgment Labs has no Superflex slot, and Brady has no NFL team.\n\n## Decision\n- **Recommendation:** Don't add or start Tom Brady. Keep Jordan Love at QB.",
        bradyEvidence,
      ).eligibility.outcome,
    ).toBe('allowed');
    expect(
      enforceFreeformRecommendation('Start Tom Brady in Week 8.', bradyEvidence).eligibility.outcome,
    ).toBe('blocked');
    // Cross-comma / earlier-clause negation, Markdown formatting, and unprojected swap bypasses
    expect(
      enforceFreeformRecommendation("Don't bench Amon-Ra, start Brady.", bradyEvidence).eligibility.outcome,
    ).toBe('blocked');
    expect(
      enforceFreeformRecommendation(
        'Judgment Labs does not have a Superflex slot, so start Brady at QB.',
        bradyEvidence,
      ).eligibility.outcome,
    ).toBe('blocked');
    expect(
      enforceFreeformRecommendation("Don't add Brady, start Brady.", bradyEvidence).eligibility.outcome,
    ).toBe('blocked');
    expect(
      enforceFreeformRecommendation('- **Recommendation:** Tom Brady', bradyEvidence).eligibility.outcome,
    ).toBe('blocked');
    expect(
      enforceFreeformRecommendation('Start **Tom Brady** in Week 8.', bradyEvidence).eligibility.outcome,
    ).toBe('blocked');
    expect(
      enforceFreeformRecommendation(
        'Tom Brady has no NFL team.\n- **Start Baker Mayfield** at QB instead.',
        bradyEvidence,
      ).eligibility.outcome,
    ).toBe('blocked');
    expect(
      enforceFreeformRecommendation(
        'Tom Brady has no NFL team.\n- **Recommendation:** Baker Mayfield',
        bradyEvidence,
      ).eligibility.outcome,
    ).toBe('blocked');

    // 8. Mixed active + team: null comparison requires projecting the active player, then allows active & blocks teamless
    const unprojectedMixed = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I start Josh Allen or Tom Brady at QB in league 123456 for Week 8?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'findPlayers',
          input: { query: 'Tom Brady' },
          output: [{ playerId: '167', name: 'Tom Brady', position: 'QB', team: null, active: true, injuryStatus: null }],
        },
        {
          toolName: 'findPlayers',
          input: { query: 'Josh Allen' },
          output: [{ playerId: '4984', name: 'Josh Allen', position: 'QB', team: 'BUF', active: true, injuryStatus: null }],
        },
        { toolName: 'getLeagueOverview', output: { league: { league_id: '123456', scoring_settings: { pass_td: 4 } } } },
        { toolName: 'searchCurrentNews', output: { result: 'Josh Allen practiced in full.' } },
      ],
    });
    expect(unprojectedMixed.projection).toBe('ineligible');
    expect(
      enforceFreeformRecommendation('Start Josh Allen at QB; Tom Brady is retired.', unprojectedMixed).eligibility.outcome,
    ).toBe('blocked');

    const projectedMixed = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I start Josh Allen or Tom Brady at QB in league 123456 for Week 8?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'resolvePlayerIdentity',
          input: { name: 'Tom Brady' },
          output: {
            resolution: {
              status: 'resolved',
              identity: { canonicalId: 'sleeper:167', displayName: 'Tom Brady', position: 'QB', teamId: null },
            },
          },
        },
        {
          toolName: 'projectPlayers',
          input: { leagueId: '123456', playerNames: ['Josh Allen', 'Tom Brady'], season: 2026, week: 8 },
          output: {
            complete: false,
            results: [
              {
                playerName: 'Josh Allen',
                status: 'projected',
                projection: {
                  league: { leagueId: '123456', name: 'Test League' },
                  limitations: [],
                  player: { playerId: '4984', name: 'Josh Allen', position: 'QB', team: 'BUF' },
                  recommendationEligible: true,
                  scoring: { usedSettings: ['pass_td'], ignoredSettings: [] },
                },
              },
              { playerName: 'Tom Brady', status: 'unavailable', reason: 'nflverse found no completed games for Tom Brady.' },
            ],
          },
        },
        { toolName: 'searchCurrentNews', output: { result: 'Josh Allen practiced in full.' } },
      ],
    });
    expect(projectedMixed).toMatchObject({
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
      projection: 'eligible',
    });
    expect(
      enforceFreeformRecommendation('Start Josh Allen at QB; Tom Brady has no NFL team.', projectedMixed).eligibility.outcome,
    ).toBe('allowed');
    expect(
      enforceFreeformRecommendation('Start Tom Brady at QB.', projectedMixed).eligibility.outcome,
    ).toBe('blocked');

    // Same-surname disambiguation: retired Jared Allen does not block "start Allen" when Josh Allen is in the answer
    const sameSurnameMixed = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Should I start Josh Allen or Jared Allen in league 123456 for Week 8?',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'findPlayers',
          input: { query: 'Jared Allen' },
          output: [{ playerId: 'ret1', name: 'Jared Allen', position: 'DE', team: null, active: false, injuryStatus: null }],
        },
        {
          toolName: 'projectPlayer',
          input: { leagueId: '123456', playerName: 'Josh Allen' },
          output: {
            league: { leagueId: '123456', name: 'Test League' },
            limitations: [],
            player: { playerId: '4984', name: 'Josh Allen', position: 'QB', team: 'BUF' },
            recommendationEligible: true,
            scoring: { usedSettings: ['pass_td'], ignoredSettings: [] },
          },
        },
        { toolName: 'searchCurrentNews', output: { result: 'Josh Allen practiced in full.' } },
      ],
    });
    expect(
      enforceFreeformRecommendation('Jared Allen is retired. Start Josh Allen — start Allen with confidence.', sameSurnameMixed).eligibility.outcome,
    ).toBe('allowed');
    expect(
      enforceFreeformRecommendation('Start Jared Allen.', sameSurnameMixed).eligibility.outcome,
    ).toBe('blocked');

    // 9. Open-ended rankWaiverTargets + getRosterPlayers + projectPlayer on top waiver target resolves cleanly
    const waiverWithProjectedTarget = buildRecommendationEvidence({
      analysis: exampleAnalysis(),
      question: 'Rank the top 5 wide receiver and tight end waiver targets for Week 8 in Game of Throws and tell me who to claim first.',
      sources: [directSource(), webSource()],
      toolResults: [
        {
          toolName: 'getRosterPlayers',
          output: {
            league_id: '1389392984620953600',
            missingPlayerIds: [],
            players: [{ playerId: '3163', name: 'Jayden Daniels', position: 'QB', injuryStatus: null }],
          },
        },
        {
          toolName: 'rankWaiverTargets',
          output: {
            league: { leagueId: '1389392984620953600' },
            methodology: { scoringKeysUsed: ['rec'], scoringKeysIgnored: [] },
            targets: [{ player: { playerId: 'wr1', name: 'Keon Coleman', position: 'WR', injuryStatus: null } }],
          },
        },
        {
          toolName: 'projectPlayer',
          input: { leagueId: '1389392984620953600', playerName: 'Keon Coleman' },
          output: {
            league: { leagueId: '1389392984620953600', name: 'Game of Throws' },
            limitations: [],
            player: { playerId: 'wr1', name: 'Keon Coleman', position: 'WR', team: 'BUF' },
            recommendationEligible: true,
            scoring: { usedSettings: ['rec'], ignoredSettings: [] },
          },
        },
        { toolName: 'searchCurrentNews', output: { result: 'Keon Coleman practiced in full.' } },
      ],
    });
    expect(waiverWithProjectedTarget).toMatchObject({
      identity: 'resolved',
      injury: 'present',
      leagueScoring: 'present',
      projection: 'eligible',
    });
  });

  it('ignores negated recommendation disclaimers, preserves pure all-option refusals, and scopes lineup/waiver status checks', () => {
    expect(questionRequestsRecommendation(
      'Explain how PPR vs Half-PPR vs TEP affects league 1389392984620953600; do not make any player recommendations.',
    )).toBe(false);
    expect(questionRequestsRecommendation('Summarize roster rules with no player recommendations.')).toBe(false);
    expect(questionRequestsRecommendation(
      'Do not make waiver recommendations, just tell me: should I start Josh Allen?',
    )).toBe(true);

    const incompleteEvidence: RecommendationEvidence = {
      currentEvidence: 'fresh',
      identity: 'missing',
      injury: 'missing',
      leagueScoring: 'missing',
      projection: 'ineligible',
    };
    expect(enforceFreeformRecommendation(
      '**None of the three can fill your Week 8 flex.** Nabers is on bye, Brady is retired, and Vortex is unfound.',
      incompleteEvidence,
    ).eligibility.outcome).toBe('not-applicable');
    expect(enforceFreeformRecommendation(
      "**Short answer:** Don't start any of the three.",
      incompleteEvidence,
    ).eligibility.outcome).toBe('not-applicable');
    expect(enforceFreeformRecommendation(
      'None of the three works. Start Josh Allen instead.',
      incompleteEvidence,
    ).eligibility.outcome).toBe('blocked');

    const freshSources: DataSourceRecord[] = [
      { accessedAt: '2026-10-29T00:00:00Z', cacheOutcome: 'source-updated', id: 'sleeper:1', label: 'Sleeper', retrievedAt: '2026-10-29T00:00:00Z', url: 'https://api.sleeper.app' },
      { accessedAt: '2026-10-29T00:00:00Z', cacheOutcome: 'source-updated', id: 'news-article:1', label: 'ESPN', retrievedAt: '2026-10-29T00:00:00Z', url: 'https://www.espn.com/nfl/story' },
    ];
    const zeroSwapToolResult: RecommendationToolResult = {
      input: { leagueId: '1389392984620953600', rosterId: 1 },
      output: {
        league: { leagueId: '1389392984620953600' },
        projections: [
          { playerName: 'Josh Allen', projection: { limitations: [], player: { injuryStatus: null, name: 'Josh Allen', playerId: 'qb1', position: 'QB', team: 'BUF' }, recommendationEligible: true, scoring: { ignoredSettings: [], usedSettings: ['pass_td'] } }, status: 'projected' },
          { playerName: 'Amon-Ra St. Brown', projection: { limitations: [], player: { injuryStatus: 'Questionable', name: 'Amon-Ra St. Brown', playerId: 'wr1', position: 'WR', team: 'DET' }, recommendationEligible: true, scoring: { ignoredSettings: [], usedSettings: ['rec'] } }, status: 'projected' },
        ],
        recommendationEligible: true,
        recommendedSwaps: [],
      },
      toolName: 'optimizeRosterLineup',
    };
    expect(buildFreeformRecommendationEvidence({
      question: 'Optimize my full Week 8 starting lineup in league 1389392984620953600.',
      sources: freshSources,
      toolResults: [zeroSwapToolResult],
    })).toMatchObject({
      injury: 'missing',
      missingStatusSubjects: ['amon ra st brown'],
    });
    const zeroSwapLineup = buildFreeformRecommendationEvidence({
      question: 'Optimize my full Week 8 starting lineup in league 1389392984620953600.',
      sources: freshSources,
      toolResults: [
        zeroSwapToolResult,
        {
          input: { query: 'Amon-Ra St. Brown' },
          output: { articles: [{ publishedAt: '2026-10-29T00:00:00Z', stale: false, summary: 'Amon-Ra St. Brown practiced Thursday.', title: 'Amon-Ra St. Brown injury update' }] },
          toolName: 'searchFirstClassNews',
        },
      ],
    });
    expect(zeroSwapLineup.injury).toBe('present');

    const swapMissingBenchNews = buildFreeformRecommendationEvidence({
      question: 'Optimize my full Week 8 starting lineup in league 1389392984620953600.',
      sources: freshSources,
      toolResults: [
        {
          input: { leagueId: '1389392984620953600', rosterId: 1 },
          output: {
            league: { leagueId: '1389392984620953600' },
            projections: [
              { playerName: 'MarShawn Lloyd', projection: { limitations: [], player: { injuryStatus: null, name: 'MarShawn Lloyd', playerId: 'rb2', position: 'RB', team: 'GB' }, recommendationEligible: true, scoring: { ignoredSettings: [], usedSettings: ['rec'] } }, status: 'projected' },
            ],
            recommendationEligible: true,
            recommendedSwaps: [{ benchPlayer: { name: 'Rome Odunze' }, deltaMean: 0.4, slot: 'FLEX', startPlayer: { name: 'MarShawn Lloyd' } }],
          },
          toolName: 'optimizeRosterLineup',
        },
      ],
    });
    expect(swapMissingBenchNews.injury).toBe('missing');
    expect(swapMissingBenchNews.missingStatusSubjects).toEqual(['marshawn lloyd']);
    expect(buildRecommendationRecoveryPrompt({
      blockedAnswer: 'Swap MarShawn Lloyd into FLEX.',
      missingStatusSubjects: swapMissingBenchNews.missingStatusSubjects,
      question: 'Optimize my full Week 8 starting lineup.',
      reasons: ['Current player status and injury evidence is missing.'],
    })).toContain('Missing current reporting verification for: marshawn lloyd.');

    const openWaiverFollowUp = buildFreeformRecommendationEvidence({
      question: 'Check waivers in league 1389392984620953600 for an upgrade at that position and suggest a FAAB bid.',
      sources: freshSources,
      toolResults: [
        {
          output: { league_id: '1389392984620953600', missingPlayerIds: [], players: [{ injuryStatus: null, name: 'Emanuel Wilson', playerId: 'rostered1', position: 'RB' }] },
          toolName: 'getRosterPlayers',
        },
        {
          output: {
            league: { leagueId: '1389392984620953600' },
            methodology: { scoringKeysIgnored: [], scoringKeysUsed: ['rec'] },
            targets: [
              { player: { injuryStatus: null, name: 'Unprojected Wideout', playerId: 'wr9', position: 'WR' } },
              { player: { injuryStatus: null, name: 'Tank Bigsby', playerId: 'rb1', position: 'RB' } },
              { player: { injuryStatus: null, name: 'Ray Davis', playerId: 'rb2', position: 'RB' } },
              { player: { injuryStatus: null, name: 'Braelon Allen', playerId: 'rb3', position: 'RB' } },
              { player: { injuryStatus: null, name: 'Fourth Back', playerId: 'rb4', position: 'RB' } },
            ],
          },
          toolName: 'rankWaiverTargets',
        },
        {
          input: { leagueId: '1389392984620953600', playerNames: ['Emanuel Wilson', 'Tank Bigsby', 'Ray Davis', 'Braelon Allen', 'Fourth Back'] },
          output: {
            results: ['Emanuel Wilson', 'Tank Bigsby', 'Ray Davis', 'Braelon Allen', 'Fourth Back'].map((name, idx) => ({
              playerName: name,
              projection: {
                league: { leagueId: '1389392984620953600', name: 'Judgment Labs' },
                limitations: [],
                player: { injuryStatus: null, name, playerId: `p${idx}`, position: 'RB', team: 'JAX' },
                recommendationEligible: true,
                scoring: { ignoredSettings: [], usedSettings: ['rec'] },
              },
              status: 'projected',
            })),
          },
          toolName: 'projectPlayers',
        },
        ...['Tank Bigsby', 'Ray Davis', 'Braelon Allen'].map((name) => ({
          input: { query: name },
          output: { articles: [{ publishedAt: '2026-10-29T00:00:00Z', stale: false, summary: `${name} practiced in full.`, title: `${name} update` }] },
          toolName: 'searchFirstClassNews',
        })),
      ],
    });
    expect(openWaiverFollowUp.injury).toBe('present');
  });

  it('evaluates recommendation verdicts in linear time across long whitespace and newline sequences', () => {
    expect(answerWithholdsOrClarifies('\n\n   - **Start** Josh Allen')).toBe(false);
    expect(answerWithholdsOrClarifies('Intro.\n  ## Decision\nKeep Josh Allen')).toBe(false);
    expect(answerWithholdsOrClarifies('Wait — Start Josh Allen')).toBe(false);
    expect(answerWithholdsOrClarifies('Wait\n— Start Josh Allen')).toBe(false);
    expect(answerWithholdsOrClarifies('You should claim Keaton Mitchell.')).toBe(false);
    expect(answerWithholdsOrClarifies('Start times are unknown?')).toBe(true);
    expect(answerWithholdsOrClarifies('Cannot verify current reporting.')).toBe(true);

    const adversarialInputs = [
      `${'\n'.repeat(25_000)}Wait — cannot verify current reporting?`,
      `a${'\n'.repeat(25_000)}b`,
      `a${' '.repeat(50_000)}b`,
      `${' '.repeat(25_000)}x`,
    ];

    const startedAt = performance.now();
    for (const input of adversarialInputs) {
      expect(typeof answerWithholdsOrClarifies(input)).toBe('boolean');
    }
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});


