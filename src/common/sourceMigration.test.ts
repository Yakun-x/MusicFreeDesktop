import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchSources } from './sourceMigration';

const original = {
    platform: 'old',
    id: 'old-01',
    title: '星图（序曲）',
    artist: '歌手甲、歌手乙',
    album: '冬日',
    duration: 205,
};
const target = {
    ...original,
    platform: 'new',
    title: '星图 (序曲)',
    artist: '歌手乙 / 歌手甲',
    id: 'new-07',
    duration: 207,
    extra: { mediaKey: 'simulated' },
};

test('只在信息充分且唯一时预选，并保留目标插件的字段', () => {
    const result = matchSources(original, [target, { ...target }], 'new');
    assert.equal(result.selected, target);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0], target);
});

test('过滤错误来源和空编号，不将同名的其他版本作为默认项', () => {
    const live = { ...target, album: '冬日演唱会' };
    const result = matchSources(
        original,
        [original, { ...target, id: '' }, live],
        'new',
    );
    assert.equal(result.selected, null);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0], live);
});

test('歌手不明、时长缺失或相差过大、专辑信息缺失时只提供手选', () => {
    for (const patch of [
        { title: '星图' },
        { artist: '未知歌手' },
        { duration: 0 },
        { duration: 208 },
        { album: '' },
    ]) {
        const result = matchSources(original, [{ ...target, ...patch }], 'new');
        assert.equal(result.selected, null);
        assert.equal(result.candidates.length, 1);
    }
});

test('不同目标编号即使在展示范围外也会参与歧义判断', () => {
    const others = Array.from({ length: 12 }, (_, index) => ({
        ...target,
        id: String(index + 1),
    }));
    const result = matchSources(original, [target, ...others], 'new');
    assert.equal(result.selected, null);
    assert.equal(result.candidates.length, 10);
});

test('同一个编号返回互相矛盾的结果时不预选', () => {
    const result = matchSources(
        original,
        [target, { ...target, title: '另一个版本' }],
        'new',
    );
    assert.equal(result.selected, null);
    assert.equal(result.candidates.length, 1);
});

test('旧来源不在线也可匹配，不要求原始编号出现在目标结果中', () => {
    const unmatched = { ...target, id: '9', title: '星图 (现场)' };
    const result = matchSources(original, [unmatched, target], 'new');
    assert.equal(result.selected, target);
    assert.equal(result.candidates[0], target);
    assert.equal(result.candidates[1], unmatched);
});
