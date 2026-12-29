import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronUp, Search, TriangleAlert } from 'lucide-react';
import formatDuration from '@common/formatDuration';
import type { SourceTrack } from '@infra/playlist/common/sourceMigration';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Input } from '@renderer/mainWindow/components/ui/Input';
import type { MatchRow } from './search';

function describe(song: SourceTrack | IMusic.IMusicItem) {
    return [song.title, song.artist, song.album, formatDuration(song.duration)].filter(Boolean).join(' · ');
}

interface MatchCardProps {
    track: SourceTrack;
    row?: MatchRow;
    duplicate: boolean;
    busy: boolean;
    searching: boolean;
    onChoose(item: IMusic.IMusicItem | null): void;
    onSearch(term: string): void;
}

export default function MatchCard({ track, row, duplicate, busy, searching, onChoose, onSearch }: MatchCardProps) {
    const { t } = useTranslation();
    const [expanded, setExpanded] = useState(false);
    const [term, setTerm] = useState([track.title, track.artist].filter(Boolean).join(' '));
    const original = describe(track);
    const selected = row?.selected;
    const status = !row
        ? t('migration.pending_match')
        : row.failed
          ? t('migration.search_failed')
          : !row.candidates.length
            ? t('migration.no_match')
            : selected
              ? describe(selected)
              : t('migration.skip_match');
    const choose = (item: IMusic.IMusicItem | null) => {
        onChoose(item);
        setExpanded(false);
    };
    return (
        <div className="source-migration__card">
            <div className="source-migration__bar">
                <div className="source-migration__track">
                    <div className="source-migration__line" title={original}>{original}</div>
                    <div className="source-migration__summary">
                        {selected && <Check size={14} aria-hidden />}
                        <span className="source-migration__line" title={status}>{status}</span>
                    </div>
                </div>
                <Button
                    variant="secondary"
                    size="sm"
                    icon={expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    aria-expanded={expanded}
                    onClick={() => setExpanded(!expanded)}
                >
                    {expanded ? t('common.collapse') : t('migration.review')}
                </Button>
            </div>
            {duplicate && (
                <div className="source-migration__warning">
                    <TriangleAlert size={14} /> {t('migration.duplicate')}
                </div>
            )}
            {row?.versionConflict && !selected && (
                <div className="source-migration__warning">
                    <TriangleAlert size={14} /> {t('migration.version_conflict')}
                </div>
            )}
            {expanded && (
                <div className="source-migration__options">
                    <div className="source-migration__detail">{original}</div>
                    {row?.candidates.map((candidate) => (
                        <Button
                            key={candidate.id}
                            size="sm"
                            variant={selected === candidate ? 'secondary' : 'ghost'}
                            icon={selected === candidate ? <Check size={14} /> : undefined}
                            className="source-migration__choice"
                            aria-pressed={selected === candidate}
                            disabled={searching}
                            onClick={() => choose(candidate)}
                        >
                            {describe(candidate)}
                        </Button>
                    ))}
                    {selected && (
                        <Button size="sm" variant="ghost" disabled={searching} onClick={() => choose(null)}>
                            {t('migration.skip')}
                        </Button>
                    )}
                    <div className="source-migration__bar">
                        <Input
                            className="source-migration__query"
                            aria-label={t('search.placeholder')}
                            value={term}
                            maxLength={160}
                            onChange={(event) => setTerm(event.target.value)}
                            disabled={busy}
                        />
                        <Button
                            size="sm"
                            variant="secondary"
                            icon={<Search size={14} />}
                            disabled={busy || !term.trim()}
                            onClick={() => onSearch(term.trim())}
                        >
                            {t('common.search')}
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}
