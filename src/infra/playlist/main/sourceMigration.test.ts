import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { ipcMain } from 'electron';
import { IPC } from '../common/constant';
import { sourceSummary, type SourcePlan, type SourceRequest, type SourceResult } from '../common/sourceMigration';
import { createQueries } from './queries';
import { registerSourceMigration } from './sourceMigration';

const schema = `
    CREATE TABLE music_sheets (
        id TEXT PRIMARY KEY, title TEXT, artwork TEXT, description TEXT, type TEXT,
        folder_path TEXT, sort_order INTEGER, created_at INTEGER, updated_at INTEGER
    );
    CREATE TABLE music_items (
        platform TEXT, id TEXT, title TEXT, artist TEXT, album TEXT,
        duration REAL, artwork TEXT, raw TEXT, PRIMARY KEY(platform, id)
    );
    CREATE TABLE sheet_music_relation (
        sheet_id TEXT, platform TEXT, music_id TEXT, sort_order INTEGER, added_at INTEGER,
        PRIMARY KEY(sheet_id, platform, music_id),
        FOREIGN KEY (platform, music_id) REFERENCES music_items(platform, id)
    );
    CREATE TABLE starred_sheets (
        platform TEXT, id TEXT, title TEXT, artwork TEXT, raw TEXT, sort_order INTEGER,
        starred_at INTEGER, PRIMARY KEY(platform, id)
    );
    INSERT INTO music_sheets(id,title,type,created_at) VALUES
        ('favorite','收藏','user',10),('second','第二张','user',20),
        ('untouched','其他','user',30),('__play_queue__','队列','system',40);
    INSERT INTO music_items VALUES
        ('removed','a','甲','歌手','专辑',90,NULL,'{}'),
        ('removed','b','乙','歌手','专辑',100,NULL,'{}'),
        ('new','two','乙','歌手','专辑',100,NULL,'{"platform":"new","id":"two","original":true}'),
        ('本地','file','文件','歌手','专辑',60,NULL,'{}');
    INSERT INTO sheet_music_relation VALUES
        ('favorite','removed','a',-20,101), ('favorite','removed','b',-10,102),
        ('favorite','new','two',5,201), ('favorite','本地','file',6,202),
        ('second','removed','a',15,301), ('second','removed','b',16,302),
        ('untouched','removed','a',1,401), ('__play_queue__','removed','a',2,501);
`;

describe('歌单来源迁移', () => {
    let db: Database.Database;
    let invoke: (payload: SourceRequest) => SourceResult;
    let plan: SourcePlan;
    let saved: number;
    const read = (sheetIds = ['favorite', 'second']) => invoke({ type: 'read', sheetIds });
    const dump = () => [
        db.prepare('SELECT * FROM music_items ORDER BY rowid').all(),
        db.prepare('SELECT * FROM sheet_music_relation ORDER BY rowid').all(),
    ];

    beforeEach(() => {
        db = new Database(':memory:');
        db.exec(schema);
        saved = 0;
        (ipcMain as any).handle = (key: string, callback: (event: unknown, payload: SourceRequest) => SourceResult) => {
            assert.equal(key, IPC.MIGRATE_SOURCE);
            invoke = (payload) => callback({}, payload);
        };
        registerSourceMigration({ getDatabase: () => db }, createQueries(db), () => saved++);
        const response = read();
        assert.equal(response.status, 'ready');
        if (response.status !== 'ready') throw new Error();
        plan = {
            type: 'apply',
            sheetIds: ['favorite', 'second'],
            revision: response.snapshot.revision,
            source: 'removed',
            target: 'new',
            changes: [
                { id: 'a', item: { platform: 'new', id: 'one', title: '甲', artist: '歌手', extra: { key: 1 } } },
                { id: 'b', item: { platform: 'new', id: 'two', title: '乙', artist: '歌手' } },
            ],
            merges: 1,
        };
    });
    afterEach(() => {
        db.close();
    });

    it('预览不写入，按真实来源列出已卸载插件的曲目，不含本地文件', () => {
        const before = dump();
        const response = read();
        if (response.status !== 'ready') throw new Error();
        const { tracks } = response.snapshot;
        assert.deepEqual(tracks.map((s) => s.id), ['a', 'b', 'two']);
        assert.deepEqual(tracks[0].sheets, ['favorite', 'second']);
        const summary = sourceSummary(tracks, 'removed', 'new', plan.changes);
        assert.equal(summary.merges, 1);
        assert.equal(summary.sheets, 2);
        assert.deepEqual(dump(), before);
        assert.equal(saved, 0);
    });

    it('按确认范围修改关联，保留顺序、加入时间、已有目标位置和元数据', () => {
        assert.deepEqual(invoke(plan), { status: 'saved', updated: 4, merged: 1 });
        assert.equal(saved, 1);
        const rows = db.prepare('SELECT * FROM sheet_music_relation ORDER BY rowid').raw().all();
        assert.deepEqual(rows, [
            ['favorite','new','one',-20,101], ['favorite','new','two',5,201],
            ['favorite','本地','file',6,202], ['second','new','one',15,301],
            ['second','new','two',16,302], ['untouched','removed','a',1,401],
            ['__play_queue__','removed','a',2,501],
        ]);
        const raw = db.prepare("SELECT raw FROM music_items WHERE platform='new' AND id=?").pluck();
        assert.deepEqual(JSON.parse(raw.get('one') as string), plan.changes[0].item);
        assert.equal(JSON.parse(raw.get('two') as string).original, true);
        assert.equal(invoke(plan).status, 'stale');
        assert.equal(saved, 1);
    });

    it('只迁移确认的歌曲，忽略其他歌单中的编辑', () => {
        db.exec("DELETE FROM sheet_music_relation WHERE sheet_id='untouched'");
        assert.deepEqual(invoke({ ...plan, changes: [plan.changes[0]], merges: 0 }),
            { status: 'saved', updated: 2, merged: 0 });
        const count = db.prepare("SELECT count(*) FROM sheet_music_relation WHERE music_id='b'").pluck();
        assert.equal(count.get(), 2);
    });

    it('确认前原歌单被编辑时拒绝过时请求', () => {
        db.exec("UPDATE sheet_music_relation SET added_at=888 WHERE sheet_id='second'");
        const before = dump();
        assert.equal(invoke(plan).status, 'stale');
        assert.deepEqual(dump(), before);
        assert.equal(saved, 0);
    });

    it('目标已有不同专辑或时长时，预览排除该版本，提交不得删除原曲', () => {
        const before = dump();
        const [a, b] = plan.changes;
        for (const fields of [{ album: '现场版' }, { duration: 103 }]) {
            const item = { ...b.item, ...fields };
            assert.deepEqual(invoke({ type: 'check', items: [a.item, item] }),
                { status: 'checked', conflicts: ['two'] });
            assert.deepEqual(invoke({ ...plan, changes: [a, { ...b, item }] }),
                { status: 'conflict', conflicts: ['two'] });
            assert.deepEqual(dump(), before);
        }
        assert.equal(saved, 0);
    });

    it('预览后未选歌单出现冲突目标时保留原曲，跳过该项可继续提交其余选择', () => {
        const [a, b] = plan.changes;
        const check = () => invoke({ type: 'check', items: [a.item, b.item] });
        assert.deepEqual(check(), { status: 'checked', conflicts: [] });
        db.exec(`
            INSERT INTO music_items VALUES ('new','one','同名以外的歌','歌手','专辑',90,NULL,NULL);
            INSERT INTO sheet_music_relation VALUES ('untouched','new','one',2,402);
        `);
        const before = dump();
        assert.deepEqual(check(), { status: 'checked', conflicts: ['one'] });
        assert.deepEqual(invoke(plan), { status: 'conflict', conflicts: ['one'] });
        assert.deepEqual(dump(), before);
        assert.equal(saved, 0);
        assert.equal(invoke({ ...plan, changes: [b] }).status, 'saved');
        const old = db.prepare(
            "SELECT sheet_id FROM sheet_music_relation WHERE platform='removed' AND music_id='a' ORDER BY sheet_id",
        );
        // 跳过的原曲仍在两张已选歌单、未选歌单和独立的播放队列中。
        assert.deepEqual(old.pluck().all(), ['__play_queue__', 'favorite', 'second', 'untouched']);
    });

    it('展示列一致也复核完整记录，拒绝版本冲突、身份不符或损坏的 raw', () => {
        const item = plan.changes[1].item;
        for (const raw of [
            JSON.stringify({ ...item, album: '重录版' }),
            JSON.stringify({ ...item, id: 'other' }),
            '{invalid',
        ]) {
            db.prepare("UPDATE music_items SET raw=? WHERE platform='new' AND id='two'").run(raw);
            const before = dump();
            assert.deepEqual(invoke({ type: 'check', items: [item] }),
                { status: 'checked', conflicts: ['two'] });
            assert.deepEqual(invoke(plan), { status: 'conflict', conflicts: ['two'] });
            assert.deepEqual(dump(), before);
        }
        assert.equal(saved, 0);
    });

    it('无效插件条目不能绕过预览校验写入数据库', () => {
        const [a, b] = plan.changes;
        const before = dump();
        for (const fields of [{ id: '[object Object]' }, { duration: -1 }, { id: 'false' }]) {
            const item = { ...a.item, ...fields };
            assert.equal(invoke({ type: 'check', items: [item] }).status, 'invalid');
            assert.equal(invoke({ ...plan, changes: [{ ...a, item }, b] }).status, 'invalid');
            assert.deepEqual(dump(), before);
        }
        assert.equal(saved, 0);
    });

    it('拒绝系统歌单、重复歌单和未知歌单', () => {
        for (const ids of [['__play_queue__'], ['favorite','favorite'], ['missing'], []]) {
            assert.equal(read(ids).status, 'invalid');
        }
    });

    it('拒绝没有确认合并、候选来源不符、重复选择和多首对应同一目标', () => {
        const before = dump();
        const [a, b] = plan.changes;
        for (const change of [
            { merges: 0 },
            { changes: [a, { id:b.id, item:{...b.item, platform:'other'} }] },
            { changes: [a, { id:a.id, item:b.item }], merges:0 },
            { changes: [a, { id:b.id, item:a.item }], merges:0 },
            { changes: [a, { id:'missing', item:b.item }], merges:0 },
            { source:'本地' },
        ]) {
            assert.equal(invoke({ ...plan, ...change }).status, 'invalid');
            assert.deepEqual(dump(), before);
        }
        assert.equal(saved, 0);
    });

    it('中途数据库写入失败时回滚先前歌曲及关联，不发刷新事件', () => {
        db.exec(`CREATE TRIGGER fail_update BEFORE UPDATE ON sheet_music_relation
            WHEN OLD.music_id='b' BEGIN SELECT RAISE(ABORT,'simulated'); END`);
        const before = dump();
        assert.equal(invoke(plan).status, 'failed');
        assert.deepEqual(dump(), before);
        assert.equal(saved, 0);
    });
});
