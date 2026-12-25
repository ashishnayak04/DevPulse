/* globals describe, it, expect, beforeEach, afterEach, vi */
const config = require('../../src/config/env');
const axios = require('axios');
const { getFileContent } = require('../../src/services/github.service');

describe('AI source lookup path confinement', () => {
  const original = config.github.token;
  beforeEach(() => { config.github.token = 'fixture-only'; });
  afterEach(() => { config.github.token = original; vi.restoreAllMocks(); });

  it('rejects paths that could traverse out of the selected repository before making an HTTP request', async () => {
    const spy = vi.spyOn(axios, 'get');
    for (const path of ['../secrets', 'src/../../other/repo', 'src/%2e%2e/x', 'src/%252e%252e/x',
      'src/foo%2fbar', String.fromCharCode(92) + 'foo', '/absolute', 'src//file', '', ['src']]) {
      await expect(getFileContent({ owner: 'fixture', name: 'repo', path })).rejects.toMatchObject({ code: 'GITHUB_INVALID_PATH' });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('URL-encodes safe file segments and enforces the tool output limit', async () => {
    const spy = vi.spyOn(axios, 'get').mockResolvedValue({
      data: { path: 'src/a #?.js', type: 'file', encoding: 'base64', content: Buffer.from('x'.repeat(20001)).toString('base64') },
    });
    const result = await getFileContent({ owner: 'fixture', name: 'repo', path: 'src/a #?.js', ref: 'main' });
    expect(spy.mock.calls[0][0]).toBe('https://api.github.com/repos/fixture/repo/contents/src/a%20%23%3F.js');
    expect(spy.mock.calls[0][1].params).toEqual({ ref: 'main' });
    expect(result.content).toHaveLength(20000);
    expect(result.truncated).toBe(true);
  });
});
