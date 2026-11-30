import type { Message } from '../../shared/contracts.ts';

export function sse(chunks: unknown[]): Response {
  const frames = chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('');
  return new Response(frames + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}

export function completionSse(model: string, message: Message): Response {
  const delta = { ...message, ...(message.tool_calls && {
    tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })),
  }) };
  return sse([{ model, choices: [{ delta, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }]);
}
