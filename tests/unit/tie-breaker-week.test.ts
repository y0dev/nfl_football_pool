// Which weeks ask for a Monday-night (tie-breaker) score, and which game that
// score is about. The participant pick screen and the commissioner override
// paths share these, so they must agree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isTieBreakerWeek } from '../../src/lib/utils';
import { getTieBreakerGame } from '../../src/lib/monday-night-utils';
import type { Game } from '../../src/types/game';

test('quarter-mark weeks and the Super Bowl are tie-breaker weeks', () => {
  for (const week of [4, 9, 14, 18]) assert.equal(isTieBreakerWeek(week, 2), true, `week ${week}`);
  assert.equal(isTieBreakerWeek(4, 3), true, 'Super Bowl');
});

test('other weeks are not', () => {
  for (const week of [1, 5, 13, 15, 17]) assert.equal(isTieBreakerWeek(week, 2), false, `week ${week}`);
  for (const week of [1, 2, 3]) assert.equal(isTieBreakerWeek(week, 3), false, `playoffs week ${week}`);
});

test('the Super Bowl week uses the Super Bowl game itself', () => {
  const superBowl = { id: 'sb', kickoff_time: '2027-02-14T23:30:00Z' } as unknown as Game;
  assert.equal(getTieBreakerGame([superBowl], 4, 3)?.id, 'sb');
  assert.equal(getTieBreakerGame([], 4, 3), null);
});
