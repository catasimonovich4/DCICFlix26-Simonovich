import { ApiError } from '@google/genai';
import { ObjectId } from 'mongodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GeminiClient, LlmUnavailableError, QuotaExhaustedError } from '../src/llm/gemini.js';
import { imputeRatings, parseResponse, rateBatch } from '../src/llm/impute-ratings.js';
import { auditLog, fakeDb } from './helpers.js';

// No test reaches the real API: the SDK class is replaced and every response is canned.
const generateContent = vi.hoisted(() => vi.fn());
vi.mock('@google/genai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@google/genai')>()),
  GoogleGenAI: class {
    models = { generateContent };
  },
}));

beforeEach(() => {
  generateContent.mockReset();
});

const batch = [
  { _id: new ObjectId(), comment: 'Loved every minute.' },
  { _id: new ObjectId(), comment: 'Boring and too long.' },
];
const [first, second] = batch.map(({ _id }) => _id.toHexString());

describe('parseResponse', () => {
  it('keeps the well-formed items of the batch', () => {
    const text = JSON.stringify([
      { id: first, rating: 5, justification: ' Enthusiastic. ' },
      { id: second, rating: 2, justification: 'Negative.' },
    ]);
    expect(parseResponse(text, batch)).toEqual(
      new Map([
        [first, { rating: 5, justification: 'Enthusiastic.' }],
        [second, { rating: 2, justification: 'Negative.' }],
      ]),
    );
  });

  it.each([['not json'], ['{"id": "x"}'], ['null']])('returns nothing for %j', (text) => {
    expect(parseResponse(text, batch).size).toBe(0);
  });

  it('drops ids outside the batch, ratings outside 1–5 and missing justifications', () => {
    const text = JSON.stringify([
      { id: new ObjectId().toHexString(), rating: 4, justification: 'Not ours.' },
      { id: first, rating: 6, justification: 'Too high.' },
      { id: first, rating: 0, justification: 'Too low.' },
      { id: first, rating: 3.5, justification: 'Not an integer.' },
      { id: first, rating: '4', justification: 'A string.' },
      { id: second, rating: 2, justification: '  ' },
      'garbage',
    ]);
    expect(parseResponse(text, batch).size).toBe(0);
  });
});

describe('rateBatch', () => {
  it('asks again only for the items that came back missing', async () => {
    const generateJson = vi
      .fn()
      .mockResolvedValueOnce(JSON.stringify([{ id: first, rating: 5, justification: 'Positive.' }]))
      .mockResolvedValueOnce(JSON.stringify([{ id: second, rating: 1, justification: 'Negative.' }]));
    const client = { generateJson } as unknown as GeminiClient;

    const results = await rateBatch(client, 'prompt', batch);

    expect(results.get(first)?.rating).toBe(5);
    expect(results.get(second)?.rating).toBe(1);
    expect(generateJson).toHaveBeenCalledTimes(2);
    expect(JSON.parse(generateJson.mock.calls[1][1] as string)).toEqual([{ id: second, comment: 'Boring and too long.' }]);
  });

  it('gives up after one retry', async () => {
    const generateJson = vi.fn().mockResolvedValue('not json');
    const results = await rateBatch({ generateJson } as unknown as GeminiClient, 'prompt', batch);
    expect(results.size).toBe(0);
    expect(generateJson).toHaveBeenCalledTimes(2);
  });
});

describe('imputeRatings', () => {
  const noProgress = async () => {};

  it('is skipped without an API key', async () => {
    const { db } = fakeDb({ find: batch });
    expect(await imputeRatings(db, auditLog(db), null, 40, noProgress)).toEqual({ status: 'omitido', changes: 0 });
  });

  it('sends no request when no rating is pending', async () => {
    const { db } = fakeDb({ find: [] });
    const generateJson = vi.fn();
    const client = { generateJson, requests: 0 } as unknown as GeminiClient;
    expect(await imputeRatings(db, auditLog(db), client, 40, noProgress)).toEqual({ status: 'terminado', changes: 0 });
    expect(generateJson).not.toHaveBeenCalled();
  });

  it('stops as "fallido" when the daily quota runs out', async () => {
    const { db } = fakeDb({ find: batch });
    const generateJson = vi.fn().mockRejectedValue(new QuotaExhaustedError('PerDay'));
    const client = { generateJson, requests: 1 } as unknown as GeminiClient;
    expect(await imputeRatings(db, auditLog(db), client, 40, noProgress)).toEqual({ status: 'fallido', changes: 0 });
  });
});

describe('GeminiClient', () => {
  const client = () => new GeminiClient('fake-key', 'test-model', 1);

  it('requests strict JSON with temperature 0 and returns the text', async () => {
    generateContent.mockResolvedValue({ text: '[]' });
    const gemini = client();
    expect(await gemini.generateJson('system', 'input', { type: 'array' })).toBe('[]');
    expect(generateContent).toHaveBeenCalledWith({
      model: 'test-model',
      contents: 'input',
      config: { systemInstruction: 'system', responseMimeType: 'application/json', responseJsonSchema: { type: 'array' }, temperature: 0 },
    });
    expect(gemini.requests).toBe(1);
  });

  it('waits the retryDelay of a per-minute 429 and tries again', async () => {
    generateContent
      .mockRejectedValueOnce(new ApiError({ status: 429, message: '{"retryDelay": "0.01s", "quotaId": "PerMinute"}' }))
      .mockResolvedValueOnce({ text: '[]' });
    const gemini = client();
    expect(await gemini.generateJson('system', 'input', {})).toBe('[]');
    expect(gemini.requests).toBe(2);
  });

  it('stops at once when the daily quota is used up', async () => {
    generateContent.mockRejectedValue(
      new ApiError({ status: 429, message: '{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}' }),
    );
    await expect(client().generateJson('system', 'input', {})).rejects.toBeInstanceOf(QuotaExhaustedError);
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('does not retry a wrong key or model', async () => {
    generateContent.mockRejectedValue(new ApiError({ status: 400, message: 'API key not valid' }));
    await expect(client().generateJson('system', 'input', {})).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(generateContent).toHaveBeenCalledTimes(1);
  });
});
