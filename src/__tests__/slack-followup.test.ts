import { describe, it, expect } from 'vitest';

/**
 * Slack bot UI behavior tests.
 *
 * Routing logic tests (session follow-ups, topic construction, metadata updates,
 * multi-model thread keys) are in slack-routing.test.ts.
 */

/**
 * Executing status deduplication
 *
 * The coordinator publishes 'executing' status multiple times (initial + after
 * each agent completes). Without dedup, "Starting implementation" would appear
 * in Slack multiple times.
 *
 * Tests the exact logic from src/slack/app.ts handleCoordinatorStatus 'executing' branch.
 */
describe('Executing status deduplication', () => {
  type PlanningState = 'investigating' | 'planning_discussion' | 'ready_to_implement' | 'implementing' | 'code_change_completed' | 'comparison_shown' | 'aborted';

  interface MinimalInfo {
    planningState?: PlanningState;
  }

  const simulateExecutingUpdate = (info: MinimalInfo) => {
    const alreadyImplementing = info.planningState === 'implementing';
    info.planningState = 'implementing';
    return { alreadyImplementing, shouldShowMessage: !alreadyImplementing };
  };

  it('first executing status produces "Starting implementation" message', () => {
    const info: MinimalInfo = { planningState: 'ready_to_implement' };
    const result = simulateExecutingUpdate(info);

    expect(result.alreadyImplementing).toBe(false);
    expect(result.shouldShowMessage).toBe(true);
    expect(info.planningState).toBe('implementing');
  });

  it('second executing status is detected as duplicate and suppressed', () => {
    const info: MinimalInfo = { planningState: 'ready_to_implement' };

    // First update
    simulateExecutingUpdate(info);

    // Second update - should be suppressed
    const result = simulateExecutingUpdate(info);
    expect(result.alreadyImplementing).toBe(true);
    expect(result.shouldShowMessage).toBe(false);
  });

  it('works correctly when planningState starts as undefined', () => {
    const info: MinimalInfo = { planningState: undefined };
    const result = simulateExecutingUpdate(info);

    expect(result.alreadyImplementing).toBe(false);
    expect(result.shouldShowMessage).toBe(true);
  });
});
