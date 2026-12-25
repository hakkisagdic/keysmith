/**
 * What kind of answer a relayed one is: the one place that decides it, for the relays (server.js), the check
 * for a prompt Ollama cut (http-adapter.js) and the thought signatures (thought-signatures.js).
 */
const SSE = 'text/event-stream';
const JSON_TYPE = 'application/json';
/** Not a type: a stream was asked for, and the untyped answer is neither one nor a JSON object or array. */
const NEITHER = '';

const BLANK_LINES = /^(?:[ \t]*(?:\r\n|\r|\n))+/;
const SSE_LINE = /^(?::|(?:data|event|id|retry)[:\r\n])/;
const FIELDS = ['data', 'event', 'id', 'retry'];
const MARK = [0xef, 0xbb, 0xbf]; // the UTF-8 byte order mark

/** Whether a content type is that of an event stream. */
export const isSse = (type) => /text\/event-stream/i.test(type || '');

/** Whether an answer cannot have a body, by its status, whatever type it names. (The relays send no HEAD request, the other such case.) */
export const isBodiless = (res) => [204, 205, 304].includes(res.status);

/** Whether the text of a stream holds an event: a `data` field with something in it. A reader is told of nothing else. */
export const hasEvent = (text) => /(?:^|[\r\n])data:[ \t]*[^\s]/.test(text);

/**
 * The content type of a source's answer, as a function that is given the body's text piece by piece until it
 * knows: the type the source names, or, when it names none, JSON unless a stream was asked for. Then the first
 * line that is not blank decides: a comment or a field of an event is a stream, `{` or `[` is JSON, and anything
 * else is `NEITHER`. Null: more is needed (blank so far, or the start of a field's name). The text comes from a
 * TextDecoder, which takes a byte order mark away.
 */
export function answerTyper(named, stream) {
  let line = '';
  return (text = '') => {
    if (named) return named;
    if (!stream) return JSON_TYPE;
    line = (line + text).replace(BLANK_LINES, '');
    if (SSE_LINE.test(line)) return SSE;
    const start = line.trimStart();
    if (!start || FIELDS.some((field) => field.startsWith(line))) return null;
    return start[0] === '{' || start[0] === '[' ? JSON_TYPE : NEITHER;
  };
}

/**
 * The type of `res`, and its body with every byte still in it. Only a streamed request's answer without a type
 * is read for it, as far as it takes to know. One that ends before that is `NEITHER`: there is no event in it.
 * One that breaks before that is a stream, as asked for, and the break is the body's own to tell. Use the
 * returned `body`: that of `res` may be taken.
 */
export async function readAnswerType(res, stream) {
  const typeOf = answerTyper(res.headers.get('content-type'), stream);
  let type = typeOf();
  if (type === null && !res.body) type = NEITHER;
  if (type !== null) return { type, sse: isSse(type), body: res.body };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const read = []; // the results of the reads so far, the last one perhaps the end or a failure
  while (type === null) {
    const next = await reader.read().catch((error) => ({ error }));
    read.push(next);
    if (next.error !== undefined) type = SSE;
    else if (next.done) type = NEITHER;
    else type = typeOf(decoder.decode(next.value, { stream: true }));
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

/**
 * The chunks of a body without the byte order mark at its start, for one that goes on in a stream that is open:
 * in the middle of a stream the mark is part of the first field's name, and a reader ignores that line.
 */
export async function* withoutMark(body) {
  let start = []; // the bytes so far while they can still be the mark
  for await (const chunk of body) {
    if (!start) {
      yield chunk;
      continue;
    }
    const bytes = Uint8Array.from([...start, ...chunk.subarray(0, MARK.length)]);
    const same = MARK.findIndex((b, i) => bytes[i] !== b);
    if (same === bytes.length) {
      start = [...bytes];
      continue;
    }
    // The mark is whole, or it is none and what was kept back goes first.
    const kept = same < 0 ? null : Uint8Array.from(start);
    const rest = same < 0 ? chunk.subarray(MARK.length - start.length) : chunk;
    start = null;
    if (kept?.length) yield kept;
    if (rest.length) yield rest;
  }
  if (start?.length) yield Uint8Array.from(start);
}
