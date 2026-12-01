export type FieldOpErrorReason =
  | 'timeout'
  | 'not_visible'
  | 'detached'
  | 'option_not_found'
  | 'readback_mismatch'
  | 'no_answer'
  | 'exception';

export interface SafeOpResult<T = void> {
  ok: boolean;
  value?: T;
  reason?: FieldOpErrorReason;
  detail?: string;
}

export interface StructuredFieldGap {
  fieldKey: string;
  label: string;
  controlType: string;
  category: string;
  required: boolean;
  reason: FieldOpErrorReason;
  detail?: string;
}

export function classifyPlaywrightError(err: unknown): FieldOpErrorReason {
  const msg = err instanceof Error ? err.message : String(err);
  if (/timeout/i.test(msg)) return 'timeout';
  if (/detached|execution context was destroyed|target closed/i.test(msg)) return 'detached';
  if (/not visible|outside of the viewport|intercepts pointer/i.test(msg)) return 'not_visible';
  return 'exception';
}

export function answerToString(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return '';
}

export async function safeOp<T>(
  op: () => Promise<T>,
  onError?: (reason: FieldOpErrorReason, detail: string) => void
): Promise<SafeOpResult<T>> {
  try {
    const value = await op();
    return { ok: true, value };
  } catch (err) {
    const reason = classifyPlaywrightError(err);
    const detail = err instanceof Error ? err.message : String(err);
    onError?.(reason, detail);
    return { ok: false, reason, detail };
  }
}
