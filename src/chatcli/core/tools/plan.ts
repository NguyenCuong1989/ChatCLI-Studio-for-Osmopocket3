/**
 * CHAT-CLI Plan Tool (plan.ts)
 *
 * Invariants:
 *  - Plan is NOT a scheduler or dependency-graph executor.
 *  - Plan has NO separate SQLite table.
 *  - plan.updated.payload = FULL Plan snapshot (never just delta operation).
 *  - PlanState = latest plan.updated snapshot when replaying session events.
 */
import { generateId, type Plan, type Task, type TaskStatus } from '../contracts.ts';

export interface PlanOperation {
  action: 'replace' | 'upsert' | 'set_status';
  tasks?: Array<{ id?: string; description: string; status?: TaskStatus; result?: string }>;
  task_id?: string;
  status?: TaskStatus;
  result?: string;
}

export function applyPlanOperation(
  current: Plan | null,
  turn_id: string,
  operation: PlanOperation
): Plan {
  const now = new Date().toISOString();
  const base: Plan = current
    ? { ...current, turn_id, tasks: current.tasks.map((t) => ({ ...t })), updated_at: now }
    : { plan_id: generateId('plan'), turn_id, tasks: [], updated_at: now };

  if (operation.action === 'replace' && Array.isArray(operation.tasks)) {
    base.tasks = operation.tasks.map((t, idx) => ({
      id: t.id || `t${idx + 1}`,
      description: String(t.description || '').trim(),
      status: t.status || 'pending',
      result: t.result,
    }));
  } else if (operation.action === 'upsert' && Array.isArray(operation.tasks)) {
    for (const incoming of operation.tasks) {
      const id = incoming.id || `t${base.tasks.length + 1}`;
      const existing = base.tasks.find((t) => t.id === id);
      if (existing) {
        existing.description = incoming.description ?? existing.description;
        if (incoming.status) existing.status = incoming.status;
        if (incoming.result !== undefined) existing.result = incoming.result;
      } else {
        base.tasks.push({
          id,
          description: incoming.description,
          status: incoming.status || 'pending',
          result: incoming.result,
        });
      }
    }
  } else if (operation.action === 'set_status' && operation.task_id && operation.status) {
    const task: Task | undefined = base.tasks.find((t) => t.id === operation.task_id);
    if (task) {
      task.status = operation.status;
      if (operation.result !== undefined) task.result = operation.result;
    }
  }

  base.updated_at = now;
  return base;
}
