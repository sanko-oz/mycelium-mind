import { describe, it, expect } from 'vitest';
import { parseJsonObject, parseTimeoutMs } from '../utils/config.js';

describe('model request options (models.extra_body / models.timeout_s)', () => {
  it('parses extra_body JSON objects and ignores everything else', () => {
    expect(parseJsonObject('{"reasoning_effort":"none"}')).toEqual({ reasoning_effort: 'none' });
    expect(parseJsonObject('{"think":false,"temperature":0.2}')).toEqual({ think: false, temperature: 0.2 });
    expect(parseJsonObject(undefined)).toEqual({});
    expect(parseJsonObject('')).toEqual({});
    expect(parseJsonObject('not json')).toEqual({});
    expect(parseJsonObject('[1,2]')).toEqual({});
    expect(parseJsonObject('"text"')).toEqual({});
  });

  it('converts timeout seconds to milliseconds, undefined keeps the SDK default', () => {
    expect(parseTimeoutMs('1800')).toBe(1_800_000);
    expect(parseTimeoutMs('2.5')).toBe(2500);
    expect(parseTimeoutMs(undefined)).toBeUndefined();
    expect(parseTimeoutMs('0')).toBeUndefined();
    expect(parseTimeoutMs('-5')).toBeUndefined();
    expect(parseTimeoutMs('abc')).toBeUndefined();
  });
});
