/**
 * MACROFASE 04 (C) — Una respuesta del asistente: política previa, rondas de herramientas acotadas, streaming de lo
 * que escribe el proveedor (nunca texto inventado por Balance) y comprobación de cifras al final.
 */
import { randomUUID } from 'node:crypto';
import type { AiGateway } from '../gateway.js';
import type { AiMessage, AiPart } from '../types.js';
import { selectTools, ungroundedNumbers } from '../context/grounding.js';
import { runTool, SnapshotCache, toolSpecs } from '../context/tools.js';
import { compactToolResult } from '../context/compact.js';
import type { FinanceSource, ToolResult } from '../context/types.js';
import { guard } from './policy.js';
import { ASSISTANT_SYSTEM } from './prompts.js';

export type AssistantEvent =
  | { type: 'tool'; name: string; title: string | null; ok: boolean }
  | { type: 'delta'; text: string };

export interface Source {
  tool: string;
  title: string;
  asOf: string;
  quality: ToolResult['quality'];
  basis: ToolResult['basis'];
  unknowns: string[];
  simulation: boolean;
}

export interface AskResult {
  kind: 'answer' | 'action' | 'advice';
  text: string;
  sources: Source[];
  ungrounded: string[];
  suggestions: string[];
  demo: boolean;
  /** Se agotaron las rondas o consultas de herramientas permitidas. */
  limited: boolean;
  modelCalls: number;
  toolCalls: number;
}

export interface AskInput {
  gateway: Pick<AiGateway, 'run'>;
  userId: string;
  question: string;
  history: { role: 'user' | 'assistant'; text: string }[];
  includeShared: boolean;
  source: FinanceSource;
  limits: { maxToolRounds: number; maxToolCalls: number };
  signal?: AbortSignal;
  onEvent?: (event: AssistantEvent) => void;
}

/** Historial que se reenvía: últimos turnos, solo texto, recortado. */
export const HISTORY_TURNS = 6;
const HISTORY_CHARS = 1500;

export async function ask(input: AskInput): Promise<AskResult> {
  const blocked = guard(input.question);
  if (blocked) {
    return { kind: blocked.kind, text: blocked.text, sources: [], ungrounded: [], suggestions: blocked.suggestions, demo: false, limited: false, modelCalls: 0, toolCalls: 0 };
  }
  const names = selectTools(input.question);
  const specs = toolSpecs(names);
  const ctx = { userId: input.userId, includeShared: input.includeShared, source: input.source };
  const cache = new SnapshotCache();
  const messages: AiMessage[] = [
    ...input.history.slice(-HISTORY_TURNS * 2).map((turn) => ({ role: turn.role, content: [{ type: 'text' as const, text: turn.text.slice(0, HISTORY_CHARS) }] })),
    { role: 'user', content: [{ type: 'text', text: input.question }] },
  ];
  const results: ToolResult[] = [];
  const runId = randomUUID();
  let toolCalls = 0;
  let limited = false;
  let demo = false;
  let text = '';
  let modelCalls = 0;
  for (let step = 0; ; step += 1) {
    const allowTools = step < input.limits.maxToolRounds && toolCalls < input.limits.maxToolCalls;
    const result = await input.gateway.run({
      userId: input.userId,
      feature: 'assistant',
      task: 'assistant',
      system: ASSISTANT_SYSTEM,
      messages,
      tools: allowTools ? specs : undefined,
      sensitivity: 'personal-financial',
      stream: true,
      signal: input.signal,
      runId,
      step,
      onEvent: (event) => { if (event.type === 'text' && event.text) input.onEvent?.({ type: 'delta', text: event.text }); },
    });
    modelCalls += 1;
    demo = demo || result.demo;
    if (!allowTools || !result.toolCalls.length) {
      text = result.text;
      if (!allowTools && step > 0) limited = limited || result.toolCalls.length > 0;
      break;
    }
    const callParts: AiPart[] = [];
    if (result.text) callParts.push({ type: 'text', text: result.text });
    const resultParts: AiPart[] = [];
    for (const call of result.toolCalls) {
      callParts.push({ type: 'tool_call', id: call.id, name: call.name, input: call.input });
      if (toolCalls >= input.limits.maxToolCalls) {
        limited = true;
        resultParts.push({ type: 'tool_result', id: call.id, name: call.name, content: JSON.stringify({ error: 'Límite de consultas de esta respuesta alcanzado. Responde con lo que ya tienes.' }), isError: true });
        continue;
      }
      toolCalls += 1;
      const outcome = await runTool(ctx, call.name, call.input, cache);
      input.onEvent?.({ type: 'tool', name: call.name, title: outcome.result?.title ?? null, ok: outcome.ok });
      if (outcome.ok && outcome.result) results.push(outcome.result);
      resultParts.push({ type: 'tool_result', id: call.id, name: call.name, content: outcome.ok ? compactToolResult(outcome.result) : JSON.stringify({ error: outcome.error }), isError: !outcome.ok });
    }
    messages.push({ role: 'assistant', content: callParts }, { role: 'user', content: resultParts });
  }
  const seen = new Set<string>();
  const sources: Source[] = [];
  for (const row of results) {
    const key = `${row.tool}:${row.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({ tool: row.tool, title: row.title, asOf: row.asOf, quality: row.quality, basis: row.basis, unknowns: row.unknowns.slice(0, 4), simulation: Boolean(row.simulation) });
  }
  return {
    kind: 'answer',
    text,
    sources,
    ungrounded: ungroundedNumbers(text, results, input.question),
    suggestions: [],
    demo,
    limited,
    modelCalls,
    toolCalls,
  };
}
