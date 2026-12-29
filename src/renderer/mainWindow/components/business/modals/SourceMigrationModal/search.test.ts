import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchBatch, type MatchRow } from './search';

const original = {
    platform: 'old', id: 'a', title: '画中', artist: '歌手', album: '专辑', duration: 98,
    sheets: ['favorite'],
};
const target = { ...original, id: 'track-1', platform: 'new' };

test('优先按歌名和歌手搜索，无结果时按歌名重试，保留目标插件返回的对象', async () => {
    const queries: string[] = [];
    const rows: MatchRow[] = [];
    const status = await searchBatch({
        target: 'new', tracks: [original], signal: new AbortController().signal, delay: 0,
        query: async (text) => {
            queries.push(text);
            return text === original.title ? [target] : [];
        },
        onRow: (_id, row) => rows.push(row),
    });
    assert.equal(status, 'done');
    assert.deepEqual(queries, ['画中 歌手', '画中']);
    assert.equal(rows[0].selected, target);
});

test('关闭或暂停时忽略迟到的结果，后续曲目不再发出查询', async () => {
    const controller = new AbortController();
    let calls = 0;
    const status = await searchBatch({
        target: 'new', tracks: [original, original], signal: controller.signal, delay: 0,
        query: async () => {
            calls++;
            controller.abort();
            return [target];
        },
        onRow: () => assert.fail(),
    });
    assert.equal(calls, 1);
    assert.equal(status, 'cancelled');
});

test('单曲自定义搜索不追加原关键词，错误只影响当前曲目', async () => {
    const rows: MatchRow[] = [];
    const queries: string[] = [];
    await searchBatch({
        target: 'new', tracks: [original], term: '其他写法', signal: new AbortController().signal,
        query: async (text) => {
            queries.push(text);
            throw new Error();
        },
        onRow: (_id, row) => rows.push(row),
    });
    assert.deepEqual(queries, ['其他写法']);
    assert.equal(rows[0].failed, true);
    assert.equal(rows[0].selected, null);
});

test('插件连续无结果会暂停，保留已经核对的行', async () => {
    const rows: MatchRow[] = [];
    const status = await searchBatch({
        target: 'new', tracks: Array(7).fill(original), delay: 0, signal: new AbortController().signal,
        query: async () => [],
        onRow: (_id, row) => rows.push(row),
    });
    assert.equal(status, 'paused');
    assert.equal(rows.length, 5);
});
