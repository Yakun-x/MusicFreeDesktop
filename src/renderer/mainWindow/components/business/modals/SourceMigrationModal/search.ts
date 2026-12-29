import { matchSources } from '@common/sourceMigration';
import type { SourceTrack } from '@infra/playlist/common/sourceMigration';

export interface MatchRow {
    candidates: IMusic.IMusicItem[];
    selected: IMusic.IMusicItem | null;
    failed?: boolean;
}

interface Batch {
    tracks: SourceTrack[];
    term?: string;
    target: string;
    signal: AbortSignal;
    query: (text: string) => Promise<IMusic.IMusicItem[]>;
    onRow: (id: string, row: MatchRow) => void;
    delay?: number;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 只使用搜索结果的元数据。请求串行，用户暂停或退出后丢弃尚未返回的结果。 */
export async function searchBatch(batch: Batch): Promise<'done' | 'paused' | 'cancelled'> {
    const { tracks, signal, target, query, onRow, delay = 400 } = batch;
    let missed = 0;
    for (const [index, track] of tracks.entries()) {
        if (index) await wait(delay);
        if (signal.aborted) return 'cancelled';
        let row: MatchRow;
        try {
            const keyword = batch.term?.trim() || [track.title, track.artist].filter(Boolean).join(' ');
            let items = await query(keyword);
            if (signal.aborted) return 'cancelled';
            if (!items.length && !batch.term && track.artist) {
                await wait(delay);
                if (signal.aborted) return 'cancelled';
                items = await query(track.title);
            }
            if (signal.aborted) return 'cancelled';
            row = matchSources(track, items, target);
        } catch {
            row = { candidates: [], selected: null, failed: true };
        }
        if (signal.aborted) return 'cancelled';
        onRow(track.id, row);
        missed = row.candidates.length ? 0 : missed + 1;
        if (missed >= 5 && index + 1 < tracks.length) return 'paused';
    }
    return 'done';
}
