import { createHash } from 'node:crypto';
import { ipcMain } from 'electron';
import type Database from 'better-sqlite3';
import { LOCAL_PLUGIN_NAME } from '@common/constant';
import { compositeKey } from '@common/mediaKey';
import { musicItemArtwork, musicItemRaw } from '@common/musicItemToSlim';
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

/** 目标可能已在其他歌单，不能用一次搜索覆盖原有资料。 */
function storeTarget(q: IPlaylistQueries, item: IMusic.IMusicItem) {
    const { platform, id, title, artist, album, duration } = item;
    requireValid(validKey(id) && validKey(title) && !item.$slim);
    requireValid(artist == null || typeof artist === 'string');
    requireValid(album == null || typeof album === 'string');
    requireValid(duration == null || (Number.isFinite(duration) && duration >= 0));
    const existing = q.getMusicItemRow.get(platform, id) as
        | (IMusic.IMusicItemBase & { raw: string | null })
        | undefined;
    const raw = musicItemRaw(item);
    requireValid(raw);
    if (existing) {
        const norm = (s: string) => s.normalize('NFKC').toLowerCase().trim();
        requireValid(!existing.title || norm(existing.title) === norm(title));
        requireValid(!existing.artist || !artist || norm(existing.artist) === norm(artist));
        if (existing.raw) {
            const prior = JSON.parse(existing.raw);
            requireValid(prior?.platform === platform && String(prior.id) === id);
            return;
        }
    }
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
    const move = db.prepare(`
        UPDATE sheet_music_relation SET platform=?, music_id=?
        WHERE sheet_id=? AND platform=? AND music_id=?
    `);
    let updated = 0;
    for (const { id, item } of changes) {
        const track = originals.get(id);
        requireValid(track && item?.platform === target);
        originals.delete(id);
        storeTarget(q, item);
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
