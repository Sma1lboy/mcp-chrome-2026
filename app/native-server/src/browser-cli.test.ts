import { describe, expect, test } from '@jest/globals';
import { parseArgs } from './browser-cli';

describe('parseArgs', () => {
  test('key=value keeps JSON types and falls back to strings', () => {
    expect(
      parseArgs(['url=http://x/?a=b', 'tabId=5', 'background=false', 'code=return 1']),
    ).toEqual({
      url: 'http://x/?a=b',
      tabId: 5,
      background: false,
      code: 'return 1',
    });
  });
  test('a single JSON object is taken whole', () => {
    expect(parseArgs(['{"selector":"#a","tabId":1}'])).toEqual({ selector: '#a', tabId: 1 });
  });
  test('rejects a bare word', () => {
    expect(() => parseArgs(['oops'])).toThrow();
  });
});
