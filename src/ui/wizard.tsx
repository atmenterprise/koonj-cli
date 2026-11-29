import { ConfirmInput, PasswordInput, Select, TextInput } from '@inkjs/ui';
import { Box, Text } from 'ink';
import { useState } from 'react';

export type Answer = string | boolean;
export type Answers = Record<string, Answer>;

interface BaseQuestion {
  id: string;
  label: string;
  hint?: string;
  /** Ask only when this returns true for the answers so far. */
  when?: (answers: Answers) => boolean;
}

export type Question =
  | (BaseQuestion & { kind: 'text'; initial: string; validate?: (value: string, answers: Answers) => string | undefined })
  | (BaseQuestion & { kind: 'password'; validate?: (value: string, answers: Answers) => string | undefined })
  | (BaseQuestion & { kind: 'confirm'; initial: boolean })
  | (BaseQuestion & { kind: 'select'; initial: string; options: { label: string; value: string }[] });

/** The questions still to ask, given the answers so far. */
export function nextQuestion(questions: readonly Question[], answers: Answers): Question | undefined {
  return questions.find((question) => !(question.id in answers) && (question.when?.(answers) ?? true));
}

function display(question: Question, value: Answer): string {
  if (question.kind === 'password') return value === '' ? '(none)' : '••••••••';
  if (question.kind === 'confirm') return value ? 'Yes' : 'No';
  if (question.kind === 'select') return question.options.find((option) => option.value === value)?.label ?? String(value);
  return value === '' ? '(none)' : String(value);
}

function Active({ question, answers, onAnswer }: { question: Question; answers: Answers; onAnswer: (value: Answer) => void }) {
  const [error, setError] = useState<string>();
  const submit = (value: string) => {
    const problem = question.kind === 'text' || question.kind === 'password' ? question.validate?.(value.trim(), answers) : undefined;
    if (problem) setError(problem);
    else onAnswer(value.trim());
  };

  return (
    <Box flexDirection="column">
      <Box gap={1}>
        <Text color="cyan">?</Text>
        <Text bold>{question.label}</Text>
        {question.kind === 'text' && <TextInput defaultValue={question.initial} onSubmit={submit} />}
        {question.kind === 'password' && <PasswordInput onSubmit={submit} />}
        {question.kind === 'confirm' && (
          <ConfirmInput
            defaultChoice={question.initial ? 'confirm' : 'cancel'}
            onConfirm={() => onAnswer(true)}
            onCancel={() => onAnswer(false)}
          />
        )}
      </Box>
      {question.kind === 'select' && (
        <Box marginLeft={2}>
          <Select options={question.options} defaultValue={question.initial} onChange={(value) => onAnswer(value)} />
        </Box>
      )}
      {question.hint && !error ? (
        <Box marginLeft={2}>
          <Text dimColor>{question.hint}</Text>
        </Box>
      ) : null}
      {error ? (
        <Box marginLeft={2}>
          <Text color="red">{error}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

/** Asks the questions one at a time, keeping answered ones on screen. */
export function Wizard({ questions, onDone }: { questions: readonly Question[]; onDone: (answers: Answers) => void }) {
  const [answers, setAnswers] = useState<Answers>({});
  const current = nextQuestion(questions, answers);
  const answered = questions.filter((question) => question.id in answers);

  const answer = (value: Answer) => {
    if (!current) return;
    const next = { ...answers, [current.id]: value };
    setAnswers(next);
    if (!nextQuestion(questions, next)) onDone(next);
  };

  return (
    <Box flexDirection="column">
      {answered.map((question) => (
        <Box key={question.id} gap={1}>
          <Text color="green">✔</Text>
          <Text>{question.label}</Text>
          <Text color="cyan">{display(question, answers[question.id] ?? '')}</Text>
        </Box>
      ))}
      {current ? <Active key={current.id} question={current} answers={answers} onAnswer={answer} /> : null}
    </Box>
  );
}
