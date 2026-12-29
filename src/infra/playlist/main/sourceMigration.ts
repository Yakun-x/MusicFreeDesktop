import { createHash } from 'node:crypto';
import { ipcMain } from 'electron';
import type Database from 'better-sqlite3';
import { LOCAL_PLUGIN_NAME } from '@common/constant';
import { compositeKey } from '@common/mediaKey';
import { musicItemArtwork, musicItemRaw } from '@common/musicItemToSlim';
import { sourceConflict, validSourceCandidate } from '@common/sourceMigration';
import { IPC, MAX_MUSIC_PER_PLAYLIST } from '../common/constant';
import {
    sourceSummary,
    type SourcePlan,
    type SourceRequest,
    type SourceResult,
    type SourceSnapshot,
    type SourceTrack,
} from '../common/sourceMigration';
import type { IPlaylistQueries } from './queries';

class InvalidPlan extends Error {}

function requireValid(value: unknown): asserts value {
    if (!value) throw new InvalidPlan();
}

function validKey(value: unknown): value is string {
    return typeof value === 'string' && value.trim() !== '' && !value.includes('\u0000');
}

function readSheets(db: Database.Database, ids: string[]): SourceSnapshot {
    requireValid(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length);
    const sheet = db.prepare("SELECT title, created_at FROM music_sheets WHERE id=? AND type='user'");
    const songs = db.prepare(`
        SELECT r.sort_order, r.added_at, m.platform, m.id, m.title, m.artist, m.album, m.duration
        FROM sheet_music_relation r JOIN music_items m ON m.platform=r.platform AND m.id=r.music_id
        WHERE r.sheet_id=? AND r.platform<>? ORDER BY r.sort_order, r.rowid
    `);
    const tracks = new Map<string, SourceTrack>();
    const hash = createHash('sha256');
    for (const id of ids) {
        requireValid(validKey(id));
        const meta = sheet.get(id);
        requireValid(meta);
        hash.update(JSON.stringify([id, meta]));
        for (const row of songs.iterate(id, LOCAL_PLUGIN_NAME)) {
            hash.update(JSON.stringify(row));
            const { platform, id: musicId, title, artist, album, duration } = row as SourceTrack;
            const key = compositeKey(platform, musicId);
            let track = tracks.get(key);
            if (!track) {
                track = { platform, id: musicId, title, artist, album, duration, sheets: [] };
                tracks.set(key, track);
            }
            track.sheets.push(id);
        }
    }
    return { tracks: [...tracks.values()], revision: hash.digest('hex') };
}

type StoredTarget = IMusic.IMusicItemBase & { raw: string | null };

function readTarget(q: IPlaylistQueries, item: IMusic.IMusicItemBase) {
    requireValid(validSourceCandidate(item) && validKey(item.id) && !item.$slim);
    return q.getMusicItemRow.get(item.platform, item.id) as StoredTarget | undefined;
}

/** 全库共用目标记录。列表展示列和播放使用的完整数据都要与本次候选相符。 */
function conflictsWithStored(item: IMusic.IMusicItemBase, existing?: StoredTarget): boolean {
    if (!existing) return false;
    if (sourceConflict(existing, item)) return true;
    if (!existing.raw) return false;
    try {
        const prior = JSON.parse(existing.raw);
        return prior?.platform !== item.platform || String(prior.id) !== item.id ||
            sourceConflict(prior, item) || sourceConflict(prior, existing);
    } catch {
        return true;
    }
}

/** 目标可能已在其他歌单，不能用一次搜索覆盖原有资料。 */
function storeTarget(q: IPlaylistQueries, item: IMusic.IMusicItem, existing?: StoredTarget) {
    if (existing?.raw) return;
    const { platform, id, title, artist, album, duration } = item;
    const raw = musicItemRaw(item);
    requireValid(raw);
    q.upsertMusicItem.run({
        platform,
        id,
        title: existing?.title || title,
        artist: existing?.artist || artist || '',
        album: existing?.album || album || '',
        duration: existing?.duration ?? duration ?? null,
        artwork: existing?.artwork ?? musicItemArtwork(item),
        raw,
    });
}

function updateSheets(
    db: Database.Database,
    q: IPlaylistQueries,
    snapshot: SourceSnapshot,
    plan: SourcePlan,
): SourceResult {
    if (snapshot.revision !== plan.revision) return { status: 'stale' };
    const { source, target, changes } = plan;
    requireValid(validKey(source) && validKey(target) && source !== target);
    requireValid(source !== LOCAL_PLUGIN_NAME && target !== LOCAL_PLUGIN_NAME);
    requireValid(Array.isArray(changes) && changes.length && changes.length <= MAX_MUSIC_PER_PLAYLIST);
    const originals = new Map<string, SourceTrack>();
    const existing = new Map<string, Set<string>>();
    for (const track of snapshot.tracks) {
        if (track.platform === source) originals.set(track.id, track);
        if (track.platform === target) existing.set(track.id, new Set(track.sheets));
    }
    const summary = sourceSummary(snapshot.tracks, source, target, changes);
    requireValid(!summary.duplicate.size && summary.merges === plan.merges);
    // 预览后其他歌单仍可能写入相同目标。先复核所有版本，冲突时整批未写入。
    const conflicts: string[] = [];
    const plans = changes.map(({ id, item }) => {
        const track = originals.get(id);
        requireValid(track && item?.platform === target);
        originals.delete(id);
        const stored = readTarget(q, item);
        if (conflictsWithStored(item, stored)) conflicts.push(item.id);
        return { id, item, track, stored };
    });
    if (conflicts.length) return { status: 'conflict', conflicts };
    const move = db.prepare(`
        UPDATE sheet_music_relation SET platform=?, music_id=?
        WHERE sheet_id=? AND platform=? AND music_id=?
    `);
    let updated = 0;
    for (const { id, item, track, stored } of plans) {
        storeTarget(q, item, stored);
        for (const sheetId of track.sheets) {
            // 原地修改两列，保留 sort_order、added_at 及未选歌单中的旧记录。
            const result = existing.get(item.id)?.has(sheetId)
                ? q.removeRelation.run({ sheetId, platform: source, musicId: id })
                : move.run(target, item.id, sheetId, source, id);
            requireValid(result.changes === 1);
            updated++;
        }
    }
    return { status: 'saved', updated, merged: summary.merges };
}

export function registerSourceMigration(
    database: { getDatabase(): Database.Database },
    queries: IPlaylistQueries,
    onSaved: () => void,
) {
    ipcMain.handle(IPC.MIGRATE_SOURCE, (_event, request: SourceRequest): SourceResult => {
        let result: SourceResult;
        try {
            const db = database.getDatabase();
            const run = db.transaction((): SourceResult => {
                if (request.type === 'check') {
                    const { items } = request;
                    requireValid(Array.isArray(items) && items.length <= 10);
                    const conflicts = items
                        .filter(item => conflictsWithStored(item, readTarget(queries, item)))
                        .map(item => item.id);
                    return { status: 'checked', conflicts };
                }
                const snapshot = readSheets(db, request.sheetIds);
                if (request.type === 'read') return { status: 'ready', snapshot };
                requireValid(request.type === 'apply');
                return updateSheets(db, queries, snapshot, request);
            });
            result = request.type === 'apply' ? run.immediate() : run();
        } catch (error) {
            return { status: error instanceof InvalidPlan ? 'invalid' : 'failed' };
        }
        if (result.status === 'saved') onSaved();
        return result;
    });
}
