/**
 * What kind of answer a relayed one is: the one place that decides it, for the relays (server.js), the check
 * for a prompt Ollama cut (http-adapter.js) and the thought signatures (thought-signatures.js).
 */
const SSE = 'text/event-stream';
const JSON_TYPE = 'application/json';

/** Whether a content type is that of an event stream. */
export const isSse = (type) => /text\/event-stream/i.test(type || '');

/**
 * The content type of a source's answer: the one it names, or, when it names none, that of what was asked for,
 * unless a stream was asked for and the body starts as a JSON object or array: no event does. `start` is the
 * body's text so far, or its newest piece while all before it was blank. Null: only blanks yet, more is needed.
 */
export function answerType(named, stream, start = '') {
  if (named) return named;
  if (!stream) return JSON_TYPE;
  const first = start.trimStart()[0];
  if (!first) return null;
  return first === '{' || first === '[' ? JSON_TYPE : SSE;
}

/**
 * The type of `res`, and its body with every byte still in it. Only a streamed request's answer without a type
 * is read for it, up to its first byte that is not blank; one that ends or breaks before that is a stream, as
 * asked for, and a break is the body's own to tell. Use the returned `body`: that of `res` may be taken.
 */
export async function readAnswerType(res, stream) {
  const named = res.headers.get('content-type');
  let type = answerType(named, stream);
  if (type || !res.body) return { type: type || SSE, sse: isSse(type || SSE), body: res.body };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const read = []; // the results of the reads so far, the last one perhaps the end or a failure
  while (!type) {
    const next = await reader.read().catch((error) => ({ error }));
    read.push(next);
    if (next.done || next.error !== undefined) type = SSE;
    else type = answerType(named, stream, decoder.decode(next.value, { stream: true }));
  }
  const body = new ReadableStream(
    {
      async pull(out) {
        const next = read.shift() ?? (await reader.read());
        if (next.error !== undefined) out.error(next.error);
        else if (next.done) out.close();
        else out.enqueue(next.value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return { type, sse: isSse(type), body };
}
