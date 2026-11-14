import { test } from 'node:test';
import assert from 'node:assert/strict';

// 限流参数调小，测试别真等
process.env.ALBION_API_MIN_GAP_MS = '0';
process.env.ALBION_API_COOLDOWN_MS = '10';

test('官方 API：429 全局暂停后重试；超过次数才报错；其他 4xx 不重试', async () => {
  const { fetchPlayerDeaths } = await import('../src/lib/albionApi');
  const realFetch = globalThis.fetch;
  const replies: number[] = [];
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    const status = replies.shift() ?? 200;
    return new Response(status === 200 ? '[]' : 'x', { status });
  }) as typeof fetch;
  try {
    replies.push(429, 429);
    assert.deepEqual(await fetchPlayerDeaths('east', 'abc'), []);
    assert.equal(calls, 3);

    calls = 0;
    replies.push(429, 429, 429, 429, 429);
    await assert.rejects(fetchPlayerDeaths('east', 'abc'), /429/);
    assert.equal(calls, 5);

    calls = 0;
    replies.push(403);
    await assert.rejects(fetchPlayerDeaths('east', 'abc'), /403/);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('死亡接口：每次请求带不重复的 _ 参数，绕开 CDN 旧缓存', async () => {
  const { fetchPlayerDeaths } = await import('../src/lib/albionApi');
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response('[]', { status: 200 });
  }) as typeof fetch;
  try {
    await fetchPlayerDeaths('east', 'abc');
    await new Promise(resolve => setTimeout(resolve, 2));
    await fetchPlayerDeaths('east', 'abc');
    assert.equal(urls.length, 2);
    for (const url of urls) {
      const params = new URL(url).searchParams;
      assert.equal(params.get('limit'), '10');
      assert.match(params.get('_') ?? '', /^\d+$/);
    }
    assert.notEqual(urls[0], urls[1]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
