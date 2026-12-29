import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Check, CircleAlert, Pause, Play, RotateCw } from 'lucide-react';
import { LOCAL_PLUGIN_NAME } from '@common/constant';
import { validSourceCandidate } from '@common/sourceMigration';
import { DEFAULT_FAVORITE_PLAYLIST_ID } from '@infra/playlist/common/constant';
import {
    sourceSummary,
    type SourceChange,
    type SourceSnapshot,
    type SourceTrack,
} from '@infra/playlist/common/sourceMigration';
import { usePlaylistList } from '@infra/playlist/renderer';
import { migrateSource } from '@infra/playlist/renderer/sourceMigration';
import pluginManager from '@infra/pluginManager/renderer';
import { useSortedSearchablePlugins } from '@infra/pluginManager/renderer/hooks';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { CheckboxGroup } from '@renderer/mainWindow/components/ui/CheckboxGroup';
import { ProgressBar } from '@renderer/mainWindow/components/ui/ProgressBar';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { excludeConflicts, searchBatch, type MatchRow } from './search';
import MatchCard from './MatchCard';
import './index.scss';

interface Props {
    sheetId: string;
    close(): void;
}

const pageSize = 10;

function usable(plugin: IPlugin.IPluginDelegate) {
    return !plugin.unavailable && plugin.platform !== LOCAL_PLUGIN_NAME &&
        plugin.supportedMethod.includes('getMediaSource');
}

function available(plugin: IPlugin.IPluginDelegate) {
    return pluginManager.getSortedSearchablePlugins('music').some(
        (p) => usable(p) && p.hash === plugin.hash && p.platform === plugin.platform,
    );
}

/** 未安装的插件也能作为原来源，新来源必须能在当前运行时搜索歌曲。 */
export default function SourceMigrationModal({ sheetId, close }: Props) {
    const { t } = useTranslation();
    const playlists = usePlaylistList().filter((s) => s.type === 'user');
    const plugins = useSortedSearchablePlugins('music');
    const [sheetIds, setSheetIds] = useState([sheetId]);
    const [snapshot, setSnapshot] = useState<SourceSnapshot | null>(null);
    const [source, setSource] = useState('');
    const [targetHash, setTargetHash] = useState('');
    const [phase, setPhase] = useState<'setup' | 'review' | 'confirm'>('setup');
    const [rows, setRows] = useState(new Map<string, MatchRow>());
    const [page, setPage] = useState(0);
    const [unresolvedOnly, setUnresolvedOnly] = useState(false);
    const [searching, setSearching] = useState<{ singleId?: string } | null>(null);
    const running = !!searching;
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [reload, setReload] = useState(0);
    const task = useRef<AbortController | null>(null);
    const writing = useRef(false);

    useEffect(() => () => task.current?.abort(), []);
    useEffect(() => {
        let current = true;
        setSnapshot(null);
        setError('');
        if (!sheetIds.length) return;
        migrateSource({ type: 'read', sheetIds }).then((result) => {
            if (!current) return;
            if (result.status !== 'ready') {
                setError('playlist.local_load_error');
                return;
            }
            setSnapshot(result.snapshot);
            const { tracks } = result.snapshot;
            setSource((old) => tracks.some((x) => x.platform === old) ? old : tracks[0]?.platform ?? '');
        }).catch(() => {
            if (current) setError('playlist.local_load_error');
        });
        return () => { current = false; };
    }, [sheetIds, reload]);

    const sources = useMemo(() => {
        const counts = new Map<string, number>();
        for (const song of snapshot?.tracks ?? []) {
            counts.set(song.platform, (counts.get(song.platform) ?? 0) + 1);
        }
        return [...counts.entries()];
    }, [snapshot]);

    const targets = plugins.filter((p) => p.platform !== source && usable(p));
    const plugin = targets.find((p) => p.hash === targetHash);
    const songs = useMemo(() => snapshot?.tracks.filter((s) => s.platform === source) ?? [],
        [snapshot, source]);
    const changes: SourceChange[] = [];
    const pending: SourceTrack[] = [];
    const retry: SourceTrack[] = [];
    for (const song of songs) {
        const row = rows.get(song.id);
        if (!row) pending.push(song);
        else if (row.selected) changes.push({ id: song.id, item: row.selected });
        else if (!row.candidates.length) retry.push(song);
    }
    const target = plugin?.platform ?? '';
    const summary = sourceSummary(snapshot?.tracks ?? [], source, target, changes);
    const visible = unresolvedOnly ? songs.filter((s) => {
        const item = rows.get(s.id)?.selected;
        return !item || summary.duplicate.has(item.id);
    }) : songs;
    const pages = Math.max(1, Math.ceil(visible.length / pageSize));
    const currentPage = Math.min(page, pages - 1);
    const start = currentPage * pageSize;

    function stop() {
        task.current?.abort();
        task.current = null;
        setSearching(null);
    }

    function dismiss() {
        if (writing.current) return;
        stop();
        close();
    }

    function reset() {
        stop();
        setRows(new Map());
        setError('');
        setPhase('setup');
        setPage(0);
        setUnresolvedOnly(false);
        setReload((n) => n + 1);
    }

    function update(id: string, row: MatchRow) {
        setRows((previous) => new Map(previous).set(id, row));
    }

    async function search(tracks: SourceTrack[], term?: string) {
        if (!tracks.length || task.current || !plugin) return;
        const controller = new AbortController();
        task.current = controller;
        setSearching({ singleId: term ? tracks[0].id : undefined });
        setPhase('review');
        setError('');
        try {
            const outcome = await searchBatch({
                tracks, target, term, signal: controller.signal, onRow: update,
                async query(text) {
                    if (!available(plugin)) throw new Error();
                    const result = await pluginManager.callPluginMethod({
                        hash: plugin.hash, method: 'search', args: [text.slice(0, 160), 1, 'music'],
                    });
                    const items = Array.isArray(result?.data) ? result.data : [];
                    return (items as IMusic.IMusicItem[]).filter(validSourceCandidate);
                },
                async check(candidates) {
                    const result = await migrateSource({
                        type: 'check',
                        items: candidates.map(({ platform, id, title, artist, album, duration }) =>
                            ({ platform, id, title, artist, album, duration })),
                    });
                    if (result.status !== 'checked') throw new Error();
                    return result.conflicts;
                },
            });
            if (outcome === 'paused' && !controller.signal.aborted) setError('migration.auto_pause');
        } finally {
            if (task.current === controller) stop();
        }
    }

    const canSave = !!plugin && !!changes.length && !summary.duplicate.size && !running && !saving;
    async function save() {
        if (!canSave || writing.current || !snapshot || !plugin || !available(plugin)) return;
        writing.current = true;
        setSaving(true);
        setError('');
        try {
            const result = await migrateSource({
                type: 'apply', revision: snapshot.revision, source, target, sheetIds,
                changes, merges: summary.merges,
            });
            if (result.status === 'saved') {
                showToast(t('migration.source_saved', { count: changes.length }), { type: 'success' });
                close();
            } else if (result.status === 'conflict') {
                const conflicts = new Set(result.conflicts);
                setRows(previous => {
                    const next = new Map(previous);
                    for (const [id, row] of previous) next.set(id, excludeConflicts(row, conflicts));
                    return next;
                });
                setPage(0);
                setUnresolvedOnly(true);
                setPhase('review');
                setError('migration.version_changed');
            } else {
                setError(result.status === 'stale' ? 'migration.stale' : 'migration.write_failed');
            }
        } catch {
            setError('migration.write_failed');
        } finally {
            writing.current = false;
            setSaving(false);
        }
    }

    const setup = phase === 'setup';
    const reviewing = phase === 'review';
    const warning = !setup && !plugin ? 'migration.target_changed' : error;
    const choices = (options: [string, string][], active: string, onSelect: (key: string) => void) =>
        options.map(([key, label]) => (
            <Button
                key={key}
                className="source-migration__choice"
                variant={key === active ? 'secondary' : 'ghost'}
                icon={key === active ? <Check size={14} /> : undefined}
                size="sm"
                aria-pressed={key === active}
                title={label}
                onClick={() => onSelect(key)}
            >
                {label}
            </Button>
        ));

    const footer = (
        <div className="source-migration__bar">
            {setup ? (
                <>
                    <Button variant="secondary" onClick={dismiss}>{t('common.cancel')}</Button>
                    <Button disabled={!plugin || !songs.length} onClick={() => search(songs)}>
                        {t('migration.match_count', { count: songs.length })}
                    </Button>
                </>
            ) : reviewing ? (
                <>
                    <Button variant="ghost" onClick={reset}>{t('common.back')}</Button>
                    {running ? (
                        <Button variant="secondary" icon={<Pause size={14} />} onClick={stop}>
                            {t('playback.pause')}
                        </Button>
                    ) : pending.length ? (
                        <Button variant="secondary" disabled={!plugin} icon={<Play size={14} />} onClick={() => search(pending)}>
                            {t('migration.continue_match')}
                        </Button>
                    ) : retry.length ? (
                        <Button variant="secondary" disabled={!plugin} icon={<RotateCw size={14} />} onClick={() => search(retry)}>
                            {t('common.retry')}
                        </Button>
                    ) : null}
                    <Button disabled={!canSave} onClick={() => { setError(''); setPhase('confirm'); }}>
                        {t('migration.preview_count', { count: changes.length })}
                    </Button>
                </>
            ) : (
                <>
                    <Button variant="secondary" disabled={saving} onClick={() => {setError(''); setPhase('review');}}>
                        {t('common.back')}
                    </Button>
                    {warning ? (
                        <Button onClick={reset}>{t('migration.reload')}</Button>
                    ) : (
                        <Button onClick={save} loading={saving} disabled={!canSave}>{t('migration.apply')}</Button>
                    )}
                </>
            )}
        </div>
    );

    return (
        <Modal
            open size="lg"
            title={t('migration.source_title')}
            subtitle={setup ? t('migration.source_hint') : undefined}
            closeOnBackdrop={false}
            closeOnEscape={!saving}
            closable={!saving}
            onClose={dismiss}
            footer={footer}
        >
            <div className="source-migration">
                {warning && (
                    <div className="source-migration__warning" role="alert">
                        <CircleAlert size={16} />{t(warning)}
                        {setup && <Button size="sm" variant="secondary" onClick={reset}>{t('common.retry')}</Button>}
                    </div>
                )}
                {setup ? (
                    <>
                        <div className="source-migration__bar">
                            <strong>{t('migration.playlists')}</strong>
                            <Button size="sm" variant="ghost" onClick={() => setSheetIds(
                                sheetIds.length === playlists.length ? [] : playlists.map((s) => s.id),
                            )}>
                                {sheetIds.length === playlists.length ? t('common.clear') : t('common.select_all')}
                            </Button>
                        </div>
                        <CheckboxGroup
                            value={sheetIds}
                            onChange={setSheetIds}
                            className="source-migration__sheets"
                            options={playlists.map((s) => ({
                                value: s.id,
                                label: s.id === DEFAULT_FAVORITE_PLAYLIST_ID
                                    ? t('media.default_favorite_sheet_name')
                                    : s.title,
                            }))}
                        />
                        {!!sheetIds.length && !snapshot && !error && t('common.loading')}
                        {snapshot && !sources.length && t('migration.no_online')}
                        {snapshot && !!sources.length && (
                            <>
                                <strong>{t('migration.from')}</strong>
                                <div className="source-migration__grid">
                                    {choices(sources.map(([key, count]) => [key, t('migration.source_count', { name: key, count })]), source, (key) => {
                                        setSource(key);
                                        setTargetHash('');
                                    })}
                                </div>
                                <strong>{t('migration.to')}</strong>
                                <div className="source-migration__grid">
                                    {choices(targets.map((p) => [p.hash, p.platform]), targetHash, setTargetHash)}
                                </div>
                                {!targets.length && t('migration.no_plugin')}
                            </>
                        )}
                    </>
                ) : (
                    <div className="source-migration__summary">
                        <span className="source-migration__line" title={source}>{source}</span>
                        <ArrowRight size={14} />
                        <span className="source-migration__line" title={target}>{target}</span>
                    </div>
                )}
                {reviewing && (
                    <>
                        <div className="source-migration__bar">
                            <span>{t('migration.progress', { done: rows.size, total: songs.length })}</span>
                            <Button size="sm" variant="ghost" onClick={() => {
                                setPage(0);
                                setUnresolvedOnly(!unresolvedOnly);
                            }}>
                                {unresolvedOnly ? t('migration.show_all') : t('migration.show_unresolved')}
                            </Button>
                        </div>
                        <ProgressBar interactive={false} value={100 * rows.size / Math.max(1, songs.length)} />
                        {summary.duplicate.size > 0 && <div role="alert" className="source-migration__warning">{t('migration.duplicate')}</div>}
                        {!visible.length && t('migration.all_reviewed')}
                        {visible.slice(start, start + pageSize).map((track) => {
                            const row = rows.get(track.id);
                            return (
                                <MatchCard
                                    key={track.id}
                                    track={track}
                                    row={row}
                                    duplicate={!!row?.selected && summary.duplicate.has(row.selected.id)}
                                    busy={running || !plugin}
                                    searching={searching?.singleId === track.id}
                                    onChoose={(item) => update(track.id, { ...row, selected: item })}
                                    onSearch={(term) => search([track], term)}
                                />
                            );
                        })}
                        {pages > 1 && (
                            <div className="source-migration__bar">
                                <Button variant="secondary" size="sm" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>
                                    {t('migration.previous_page')}
                                </Button>
                                <span>{currentPage + 1} / {pages}</span>
                                <Button variant="secondary" size="sm" disabled={currentPage + 1 === pages} onClick={() => setPage(currentPage + 1)}>
                                    {t('migration.next_page')}
                                </Button>
                            </div>
                        )}
                    </>
                )}
                {phase === 'confirm' && (
                    <>
                        <strong>{t('migration.confirm_count', { count: changes.length, sheets: summary.sheets })}</strong>
                        <div>{t('migration.retain', { count: songs.length - changes.length })}</div>
                        {!!summary.merges && (
                            <div className="source-migration__warning">
                                <CircleAlert size={16} />{t('migration.merge_count', { count: summary.merges })}
                            </div>
                        )}
                        <div className="source-migration__detail">{t('migration.scope')}</div>
                    </>
                )}
            </div>
        </Modal>
    );
}
