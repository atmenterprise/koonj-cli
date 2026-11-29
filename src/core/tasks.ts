/**
 * Progress events emitted by long-running operations. Operations stay free
 * of UI code; the Ink layer folds these events into a task list.
 */
export type TaskEvent =
  | { type: 'start'; id: string; label: string }
  | { type: 'progress'; id: string; detail: string; fraction?: number }
  | { type: 'done'; id: string; detail?: string }
  | { type: 'warn'; id: string; detail: string }
  | { type: 'skip'; id: string; detail?: string }
  | { type: 'fail'; id: string; error: string };

export type Emit = (event: TaskEvent) => void;

export const noEmit: Emit = () => {};

export type Progress = (detail: string, fraction?: number) => void;

/**
 * Runs one step, emitting start/done/fail around it. `summary` turns the
 * step's result into the detail shown next to the finished step.
 */
export async function task<T>(
  emit: Emit,
  id: string,
  label: string,
  run: (progress: Progress) => Promise<T>,
  summary?: (result: T) => string | undefined,
): Promise<T> {
  emit({ type: 'start', id, label });
  try {
    const result = await run((detail, fraction) =>
      emit(fraction === undefined ? { type: 'progress', id, detail } : { type: 'progress', id, detail, fraction }),
    );
    const detail = summary?.(result);
    emit(detail === undefined ? { type: 'done', id } : { type: 'done', id, detail });
    return result;
  } catch (error) {
    emit({ type: 'fail', id, error: error instanceof Error ? error.message.split('\n')[0] ?? '' : String(error) });
    throw error;
  }
}

/** Counts Compose progress lines with a given status, e.g. images "Pulled" out of the total. */
export function counter(total: number, progress: Progress, noun: string) {
  const seen = new Set<string>();
  return (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    progress(`${Math.min(seen.size, total)}/${total} ${noun}`, total === 0 ? 1 : Math.min(seen.size / total, 1));
  };
}
