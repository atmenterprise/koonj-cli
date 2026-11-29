import { ConfirmInput, Spinner } from '@inkjs/ui';
import { Box, Static, Text, useApp } from 'ink';
import { createContext, useCallback, useContext, useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { KoonjError } from '../core/errors.js';
import { redact } from '../core/redact.js';
import type { Emit, TaskEvent } from '../core/tasks.js';

// ── Tasks ─────────────────────────────────────────────────────────────────────

export type TaskState = 'running' | 'done' | 'warn' | 'skip' | 'fail';

export interface TaskRow {
  id: string;
  label: string;
  state: TaskState;
  detail?: string;
}

export function tasksReducer(rows: TaskRow[], event: TaskEvent): TaskRow[] {
  if (event.type === 'start') {
    const existing = rows.findIndex((row) => row.id === event.id);
    const row: TaskRow = { id: event.id, label: event.label, state: 'running' };
    return existing === -1 ? [...rows, row] : rows.map((r, i) => (i === existing ? row : r));
  }
  const update = (patch: Partial<TaskRow>) => {
    const found = rows.some((row) => row.id === event.id);
    if (!found) return [...rows, { id: event.id, label: event.id, state: 'done' as const, ...patch }];
    return rows.map((row) => (row.id === event.id ? { ...row, ...patch } : row));
  };
  switch (event.type) {
    case 'progress':
      return update({ detail: event.detail });
    case 'done':
      return update(event.detail === undefined ? { state: 'done', detail: '' } : { state: 'done', detail: event.detail });
    case 'warn':
      return update({ state: 'warn', detail: event.detail });
    case 'skip':
      return update(event.detail === undefined ? { state: 'skip' } : { state: 'skip', detail: event.detail });
    case 'fail':
      return update({ state: 'fail', detail: event.error });
  }
}

export interface LogLine {
  symbol: string;
  color: string;
  text: string;
}

/** Task rows (for the live view) plus an append-only log (for CI and piped output). */
export interface Tasks {
  rows: TaskRow[];
  log: LogLine[];
}

const EMPTY_TASKS: Tasks = { rows: [], log: [] };

/** The log line an event adds, or null. Progress is logged only for counts ("3/6 images"), not byte streams. */
export function logLineFor(rows: readonly TaskRow[], event: TaskEvent): LogLine | null {
  const label = event.type === 'start' ? event.label : (rows.find((row) => row.id === event.id)?.label ?? event.id);
  switch (event.type) {
    case 'start':
      return { symbol: '▸', color: 'cyan', text: label };
    case 'progress': {
      const previous = rows.find((row) => row.id === event.id)?.detail;
      return /^\d+\/\d+ /.test(event.detail) && event.detail !== previous ? { symbol: ' ', color: 'gray', text: `  ${label}: ${event.detail}` } : null;
    }
    case 'done':
      return { symbol: '✔', color: 'green', text: event.detail ? `${label} (${event.detail})` : label };
    case 'warn':
      return { symbol: '⚠', color: 'yellow', text: `${label}: ${event.detail}` };
    case 'skip':
      return { symbol: '–', color: 'gray', text: event.detail ? `${label}: ${event.detail}` : label };
    case 'fail':
      return { symbol: '✖', color: 'red', text: `${label}: ${event.error.split('\n')[0]!.replace(/:$/, '')}` };
  }
}

export function tasksStateReducer(state: Tasks, event: TaskEvent): Tasks {
  const line = logLineFor(state.rows, event);
  return { rows: tasksReducer(state.rows, event), log: line ? [...state.log, line] : state.log };
}

export function useTasks(): [Tasks, Emit] {
  const [tasks, dispatch] = useReducer(tasksStateReducer, EMPTY_TASKS);
  return [tasks, dispatch];
}

const SYMBOLS: Record<Exclude<TaskState, 'running'>, [string, string]> = {
  done: ['✔', 'green'],
  warn: ['⚠', 'yellow'],
  skip: ['–', 'gray'],
  fail: ['✖', 'red'],
};

/**
 * Live, redrawing task list in a terminal; in CI or piped output, an
 * append-only log written as each step starts and finishes (Ink otherwise
 * prints only the final frame there, which leaves long installs silent).
 */
export function TaskList({ tasks }: { tasks: Tasks }) {
  const { liveOutput } = useUi();
  if (!liveOutput) {
    return (
      <Static items={tasks.log}>
        {(line, index) => (
          <Text key={index}>
            <Text color={line.color}>{line.symbol}</Text> {redact(line.text)}
          </Text>
        )}
      </Static>
    );
  }
  return (
    <Box flexDirection="column">
      {tasks.rows.map((row) => (
        <Box key={row.id} gap={1}>
          {row.state === 'running' ? (
            <Spinner label={row.label} />
          ) : (
            <Text>
              <Text color={SYMBOLS[row.state][1]}>{SYMBOLS[row.state][0]}</Text> {row.label}
            </Text>
          )}
          {row.detail ? <Text dimColor>{redact(row.detail)}</Text> : null}
        </Box>
      ))}
    </Box>
  );
}

// ── UI environment ────────────────────────────────────────────────────────────

export interface UiEnvironment {
  /** The terminal redraws (a TTY outside CI). False → append-only output. */
  liveOutput: boolean;
  /** Prompts are possible (stdin and stdout are a TTY, not CI). */
  canPrompt: boolean;
}

const UiContext = createContext<UiEnvironment>({ liveOutput: true, canPrompt: true });

export const UiProvider = UiContext.Provider;

export function useUi(): UiEnvironment {
  return useContext(UiContext);
}

// ── Errors ────────────────────────────────────────────────────────────────────

export function ErrorView({ error }: { error: unknown }) {
  const message = redact(error instanceof Error ? error.message : String(error));
  const hint = error instanceof KoonjError ? error.hint : undefined;
  const details = error instanceof KoonjError ? error.details : [];
  const stack = process.env.KOONJ_DEBUG && error instanceof Error && !(error instanceof KoonjError) ? error.stack : undefined;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color="red">{message}</Text>
      {details.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          {details.map((line, index) => (
            <Text key={index} dimColor>
              {redact(line)}
            </Text>
          ))}
        </Box>
      ) : null}
      {hint ? (
        <Box marginTop={details.length > 0 ? 1 : 0}>
          <Text color="yellow">{redact(hint)}</Text>
        </Box>
      ) : null}
      {stack ? <Text dimColor>{redact(stack)}</Text> : null}
    </Box>
  );
}

// ── Exit ──────────────────────────────────────────────────────────────────────

/**
 * Returns `finish(code)`: sets the process exit code and unmounts after the
 * current frame has been drawn, so the final output stays on screen.
 */
export function useFinish(): (code?: number) => void {
  const { exit } = useApp();
  const [code, setCode] = useState<number | null>(null);
  useEffect(() => {
    if (code === null) return;
    process.exitCode = code;
    const timer = setTimeout(() => exit(), 0);
    return () => clearTimeout(timer);
  }, [code, exit]);
  return useCallback((value = 0) => setCode(value), []);
}

// ── Operations ────────────────────────────────────────────────────────────────

export type OperationState<T> =
  | { status: 'idle' }
  | { status: 'running' }
  | { status: 'done'; result: T }
  | { status: 'error'; error: unknown };

/**
 * Runs an async operation once `enabled` is true, feeding its task events
 * into a task list. The operation never re-runs on re-render.
 */
export function useOperation<T>(run: (emit: Emit) => Promise<T>, enabled = true) {
  const [tasks, emit] = useTasks();
  const [state, setState] = useState<OperationState<T>>({ status: 'idle' });
  const started = useRef(false);
  // The operation runs at most once, so the function from the first render is the one used.
  const runRef = useRef(run);

  useEffect(() => {
    if (!enabled || started.current) return;
    started.current = true;
    setState({ status: 'running' });
    runRef.current(emit).then(
      (result) => setState({ status: 'done', result }),
      (error: unknown) => setState({ status: 'error', error }),
    );
  }, [enabled, emit]);

  return { tasks, state };
}

/** Runs an operation and finishes the process when it settles: exit 0 on success, 1 on error. */
export function useOperationWithExit<T>(run: (emit: Emit) => Promise<T>, enabled = true) {
  const operation = useOperation(run, enabled);
  const finish = useFinish();
  const { status } = operation.state;
  useEffect(() => {
    if (status === 'done') finish(0);
    if (status === 'error') finish(1);
  }, [status, finish]);
  return operation;
}

// ── Prompts ───────────────────────────────────────────────────────────────────

export function Confirm({
  message,
  defaultYes = false,
  onAnswer,
}: {
  message: ReactNode;
  defaultYes?: boolean;
  onAnswer: (yes: boolean) => void;
}) {
  return (
    <Box gap={1}>
      <Text bold>{message}</Text>
      <ConfirmInput defaultChoice={defaultYes ? 'confirm' : 'cancel'} onConfirm={() => onAnswer(true)} onCancel={() => onAnswer(false)} />
    </Box>
  );
}

export function Heading({ children }: { children: ReactNode }) {
  // Without a live terminal, Ink prints the step log as it happens and this
  // frame only at the end, so a title would land below the steps it introduces.
  if (!useUi().liveOutput) return null;
  return (
    <Box marginBottom={1}>
      <Text bold color="cyan">
        {children}
      </Text>
    </Box>
  );
}

export function KeyValues({ entries }: { entries: readonly [string, ReactNode][] }) {
  const width = Math.max(0, ...entries.map(([key]) => key.length)) + 2;
  return (
    <Box flexDirection="column">
      {entries.map(([key, value]) => (
        <Box key={key}>
          <Box width={width}>
            <Text dimColor>{key}</Text>
          </Box>
          <Text>{value}</Text>
        </Box>
      ))}
    </Box>
  );
}
