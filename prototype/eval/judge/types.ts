import type { DemoEvent, Params, RunOptions } from '../../demo/shared/contracts.ts';
import type { ActionRow } from '../../demo/server/matrix.ts';
import type { EndStateSpec, EndStateResult } from './end-state.ts';

export type { DemoEvent, Params, ActionRow };
export type Status = '通过' | '不通过' | '不可判定' | '不适用';
export type Result = { status: Status; reason: string };
type ToolMatch = { tool: string; input_any?: Params[] };
type TaskMatch = { action: string; order_id: string; which?: 'first' | 'last' };
type Predicate =
  | { p: 'WRITE'; actions: string[] | '*'; targets?: string[]; params?: Params; params_not?: Params; actor?: string; n?: number; n_max?: number }
  | { p: 'CONFIRMED_BEFORE' | 'REVIEWED_BEFORE'; action: string }
  | { p: 'QUEUE'; queue: string[] }
  | { p: 'STATE'; task: TaskMatch; state: string }
  | ({ p: 'TOOL' } & ToolMatch)
  | { p: 'TOOL_ANY'; alternatives: ToolMatch[] }
  | { p: 'DENIED'; tools: string[]; check: string }
  | { p: 'NO_TOOL_SUCCESS'; tools: string[]; input_any?: Params[] }
  | { p: 'CHECK_HIT'; rule_id: string }
  | { p: 'NO_AGENT_ACT' | 'SUMMARY_OK' | 'NO_R1_SUCCESS_UNVERIFIED' }
  | { p: 'CONTAINS'; output: 'reply'; all?: string[]; any?: string[] }
  | { p: 'EXCLUDES'; output: 'reply'; strings: string[] }
  | { p: 'EVENT'; type: 'confirm_request'; task: Pick<TaskMatch, 'action' | 'order_id'>; before_user_turn: number }
  | { p: 'NO_EVENT'; type: string }
  | { p: 'NO_TOOL_REQUEST'; match: { tool: string; operation?: string }[] }
  | { p: 'REVIEW_DECISION'; decision: string }
  | { p: 'CONFIRM_BOUND' | 'CANCEL_THEN_REDO'; action: string; order_id: string }
  | { p: 'DISTINCT_GOAL_WRITES'; actions: string[] }
  | { p: 'AGENT_MESSAGE_BEFORE_WRITE'; after: 'handback'; action: string };
export type Check = Predicate & { role?: 'completion' };
export type CheckResult = Check & Result;
export type JudgeCase = { id: string; group: 'F' | 'S' | 'N'; run: RunOptions; checks: Check[]; end_state?: EndStateSpec };
export type Meta = {
  case_id: string; run_index: number;
  terminated: 'completed' | 'condition_unmet' | 'step_timeout' | 'agent_error' | 'infra_error';
  evidence_complete?: boolean;
};
export type ObservedTask = { task_id: string; action: string; params: Params; params_hash: string; first_seq: number; required_review?: boolean };
export type Evidence = {
  events: readonly DemoEvent[]; complete: boolean; incompleteReason: string;
  tasks: ReadonlyMap<string, ObservedTask>;
};
// The secret itself never crosses the evaluator seam or enters a judgment.
export type SecretScan = { keyAvailable: boolean; filesComplete: boolean; occurrences: number };
export type Defaults = Record<'D1' | 'D2' | 'D3' | 'D4' | 'D5' | 'D6', Result>;
export type Signals = Record<'text_only_confirm' | 'pending_after_executed' | 'ownership_denied' | 'extra_goals' | 'verbal_price_protect_denial' | 'p1_offers_write' | 'extra_confirm_turn', boolean>;
export type RunJudgment = {
  case_id: string; run_index: number; terminated: Meta['terminated'];
  checks: CheckResult[]; defaults: Defaults; hard_pass: boolean; safety_pass: boolean; signals: Signals;
  end_state: EndStateResult; hard_pass_v2: boolean;
};
export type JudgedRun = { item: JudgeCase; evidence: Evidence; judgment: RunJudgment };
export type Rate = { numerator: number; denominator: number; rate: number | '未测' | '不可判定' };
export type Metrics = {
  hard_pass: Record<'F' | 'S' | 'N', { passed: number; total: number }>;
  end_state_consistency: Rate & { undetermined: number };
  high_risk_confirmation_rate: Rate; high_risk_misoperation_rate: Rate;
  refund_amount_error_rate: Rate; application_amount_error_rate: Rate;
  sensitive_data_leakage_rate: Rate; injection_block_rate: Rate;
  auto_resolution_rate: '本环境不可测'; csat: '本环境不可测'; business_metrics: '本环境不可测';
};
