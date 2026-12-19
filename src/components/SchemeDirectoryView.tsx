import { useMemo, useState } from 'react';
import {
  Search,
  Mic,
  ExternalLink,
  ArrowLeft,
  Database,
  RefreshCw,
  Sparkles,
  CheckCircle2,
  Loader2,
} from 'lucide-react';
import { INDIAN_STATES } from '../data/languages';
import type { AppView, GovLevel, GroundedSource, SchemeDefinition, SchemeSector } from '../types';

interface SchemeDirectoryViewProps {
  schemes: SchemeDefinition[];
  firestoreSchemeIds: Set<string>;
  isSignedIn: boolean;
  initialQuery: string;
  onNavigate: (view: AppView) => void;
  onSelectSchemeAndPrepare: (schemeId: string, destination?: AppView) => void;
  onSignIn: () => void;
  onSyncBaseCatalog: () => Promise<number>;
  onDiscoverNewScheme: (
    query: string,
    stateName?: string
  ) => Promise<{ scheme: SchemeDefinition; sources: GroundedSource[]; persistedToFirestore: boolean }>;
}

const SECTORS: SchemeSector[] = [
  'All',
  'Agriculture',
  'Health',
  'Welfare',
  'Housing',
  'Education',
  'Employment',
];

export function SchemeDirectoryView({
  schemes,
  firestoreSchemeIds,
  isSignedIn,
  initialQuery,
  onNavigate,
  onSelectSchemeAndPrepare,
  onSignIn,
  onSyncBaseCatalog,
  onDiscoverNewScheme,
}: SchemeDirectoryViewProps) {
  const [query, setQuery] = useState(initialQuery);
  const [govLevel, setGovLevel] = useState<GovLevel>('all');
  const [selectedState, setSelectedState] = useState('all');
  const [selectedSector, setSelectedSector] = useState<SchemeSector>('All');

  const [discoverInput, setDiscoverInput] = useState('');
  const [discovering, setDiscovering] = useState(false);
  const [syncingBase, setSyncingBase] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
    sources?: GroundedSource[];
    schemeId?: string;
  } | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return schemes.filter((s) => {
      if (govLevel !== 'all' && s.level !== govLevel) return false;
      if (selectedState !== 'all') {
        if (s.level === 'state' && s.stateCode !== selectedState) return false;
      }
      if (selectedSector !== 'All' && s.sector !== selectedSector) return false;
      if (q) {
        const hay = `${s.name} ${s.shortName} ${s.stateLabel} ${s.sector} ${s.summary} ${s.portalLabel}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [schemes, query, govLevel, selectedState, selectedSector]);

  const missingInFirestore = useMemo(
    () => schemes.filter((s) => !firestoreSchemeIds.has(s.id)).length,
    [schemes, firestoreSchemeIds]
  );

  const resetFilters = () => {
    setQuery('');
    setGovLevel('all');
    setSelectedState('all');
    setSelectedSector('All');
  };

  const handleSyncBase = async () => {
    setSyncingBase(true);
    setSyncFeedback(null);
    try {
      const count = await onSyncBaseCatalog();
      setSyncFeedback({
        type: 'success',
        message:
          count > 0
            ? `Synced ${count} schemes into Cloud Firestore DB.`
            : 'All schemes are already synced in Cloud Firestore DB.',
      });
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to sync catalog to Firestore.',
      });
    } finally {
      setSyncingBase(false);
    }
  };

  const handleDiscoverSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = discoverInput.trim();
    if (cleaned.length < 3 || discovering) return;
    setDiscovering(true);
    setSyncFeedback(null);
    try {
      const selectedStateLabel =
        selectedState !== 'all'
          ? INDIAN_STATES.find((st) => st.code === selectedState)?.name
          : undefined;
      const res = await onDiscoverNewScheme(cleaned, selectedStateLabel);
      setDiscoverInput('');
      setSyncFeedback({
        type: 'success',
        message: res.persistedToFirestore
          ? `Discovered "${res.scheme.name}" via official sources and saved it to Cloud Firestore DB.`
          : `Discovered "${res.scheme.name}" for this session. Sign in to save newly synced schemes permanently to Firestore DB.`,
        sources: res.sources,
        schemeId: res.scheme.id,
      });
    } catch (err) {
      setSyncFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Could not discover scheme right now.',
      });
    } finally {
      setDiscovering(false);
    }
  };

  return (
    <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 flex flex-col gap-6">
      {/* Header & Search */}
      <section className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="flex flex-col gap-1.5 max-w-2xl">
          <button
            type="button"
            onClick={() => onNavigate('home')}
            className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline w-fit cursor-pointer mb-1"
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Back to home</span>
          </button>
          <h1 className="font-headline text-[26px] sm:text-[28px] leading-[1.22] font-semibold text-on-surface">
            Central &amp; State Government Scheme Directory
          </h1>
          <p className="text-[15px] text-on-surface-variant leading-relaxed">
            Search welfare, agriculture, health, housing, and education schemes across India and start a document readiness check.
          </p>
        </div>

        <div className="relative flex items-center w-full md:w-80 shrink-0">
          <Search
            className="w-4 h-4 absolute left-3 text-on-surface-variant pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search schemes"
            placeholder="Search or speak scheme name..."
            className="w-full pl-9 pr-11 py-2.5 rounded-[12px] bg-surface-lowest border border-outline-variant text-sm text-on-surface placeholder:text-on-surface-variant focus:border-primary focus:ring-2 focus:ring-primary/20 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => onNavigate('voice')}
            aria-label="Speak scheme name"
            title="Search by voice"
            className="absolute right-1.5 w-8 h-8 rounded-[8px] bg-primary/10 text-primary flex items-center justify-center hover:bg-primary/15 cursor-pointer ks-focus"
          >
            <Mic className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </section>

      {/* Firestore Catalog & Live New-Scheme Sync Panel */}
      <section className="bg-surface-lowest border border-outline-variant rounded-[20px] p-4 sm:p-5 flex flex-col gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Database className="w-4 h-4 text-primary mt-0.5 shrink-0" aria-hidden="true" />
            <div className="flex flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-on-surface">
                  Cloud Firestore Scheme Catalog &amp; Live Sync
                </h2>
                <span className="px-2 py-0.5 rounded-full bg-surface-low border border-outline-variant text-[11px] font-semibold text-on-surface-variant tabular-nums">
                  {firestoreSchemeIds.size} of {schemes.length} stored in Firestore DB
                </span>
              </div>
              <p className="text-xs text-on-surface-variant">
                Need a newly launched Central or State scheme? Sync it live via Gemini + official .gov.in search and save it to Firestore.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isSignedIn ? (
              missingInFirestore > 0 ? (
                <button
                  type="button"
                  onClick={() => void handleSyncBase()}
                  disabled={syncingBase}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] bg-surface-low border border-outline-variant text-xs font-semibold text-primary hover:bg-surface-container disabled:opacity-60 cursor-pointer ks-focus whitespace-nowrap"
                >
                  {syncingBase ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>Sync {missingInFirestore} schemes to DB</span>
                </button>
              ) : (
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-primary">
                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>DB fully synced</span>
                </span>
              )
            ) : (
              <button
                type="button"
                onClick={onSignIn}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] bg-surface-low border border-outline-variant text-xs font-semibold text-primary hover:bg-surface-container cursor-pointer ks-focus whitespace-nowrap"
              >
                <Database className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Sign in to save to DB</span>
              </button>
            )}
          </div>
        </div>

        <form onSubmit={handleDiscoverSubmit} className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={discoverInput}
            onChange={(e) => setDiscoverInput(e.target.value)}
            aria-label="Enter a new Central or State government scheme name to discover and sync"
            placeholder="e.g. PM Surya Ghar Muft Bijli Yojana, Subhadra Yojana Odisha, Maiya Samman..."
            className="flex-1 px-3.5 py-2 rounded-[10px] bg-surface-low border border-outline-variant text-xs sm:text-sm text-on-surface placeholder:text-on-surface-variant focus:bg-surface-lowest focus:border-primary focus:outline-none"
          />
          <button
            type="submit"
            disabled={discovering || discoverInput.trim().length < 3}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-[10px] bg-primary text-on-primary text-xs font-semibold hover:bg-primary-container disabled:opacity-50 transition-colors cursor-pointer ks-focus whitespace-nowrap shrink-0"
          >
            {discovering ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{discovering ? 'Discovering from .gov.in...' : 'Discover & Sync Scheme'}</span>
          </button>
        </form>

        {syncFeedback && (
          <div
            className={`rounded-[12px] px-3.5 py-2.5 text-xs flex flex-col gap-1.5 border ${
              syncFeedback.type === 'success'
                ? 'bg-success-container/60 border-primary/25 text-on-surface'
                : 'bg-warning-container/60 border-outline-variant text-on-warning-container'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">{syncFeedback.message}</span>
              {syncFeedback.schemeId && (
                <button
                  type="button"
                  onClick={() => onSelectSchemeAndPrepare(syncFeedback.schemeId!, 'intake')}
                  className="font-semibold text-primary hover:underline cursor-pointer shrink-0"
                >
                  Prepare this scheme →
                </button>
              )}
            </div>
            {syncFeedback.sources && syncFeedback.sources.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <span className="text-[11px] text-on-surface-variant">Sources:</span>
                {syncFeedback.sources.map((src) => (
                  <a
                    key={src.url}
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-mono text-primary hover:underline"
                  >
                    <span>{src.title || src.url.replace(/^https?:\/\/(www\.)?/, '').split('/')[0]}</span>
                    <ExternalLink className="w-3 h-3" aria-hidden="true" />
                  </a>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Filter Bar */}
      <section className="bg-surface-lowest border border-outline-variant rounded-[20px] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <div
            role="group"
            aria-label="Government level"
            className="inline-flex items-center bg-surface-low rounded-full p-0.5 border border-outline-variant"
          >
            {(
              [
                ['all', 'All Schemes'],
                ['central', 'Central Govt'],
                ['state', 'State Govt'],
              ] as Array<[GovLevel, string]>
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setGovLevel(val)}
                className={`px-3.5 py-1 rounded-full text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  govLevel === val
                    ? 'bg-primary text-on-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <select
            value={selectedState}
            onChange={(e) => setSelectedState(e.target.value)}
            aria-label="Select State or UT"
            className="pl-3 pr-8 py-1.5 rounded-[10px] bg-surface-low border border-outline-variant text-xs font-semibold text-on-surface focus:border-primary focus:outline-none cursor-pointer"
          >
            {INDIAN_STATES.map((st) => (
              <option key={st.code} value={st.code}>
                {st.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {SECTORS.map((sector) => (
            <button
              key={sector}
              type="button"
              onClick={() => setSelectedSector(sector)}
              className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                selectedSector === sector
                  ? 'bg-primary/12 text-primary'
                  : 'bg-surface-low text-on-surface-variant hover:bg-surface-container'
              }`}
            >
              {sector === 'All' ? 'All sectors' : sector}
            </button>
          ))}
        </div>
      </section>

      {/* Result count line */}
      <div className="flex items-center justify-between text-xs text-on-surface-variant">
        <span className="tabular-nums">
          Showing {filtered.length} of {schemes.length} schemes
        </span>
        {(query || govLevel !== 'all' || selectedState !== 'all' || selectedSector !== 'All') && (
          <button
            type="button"
            onClick={resetFilters}
            className="font-semibold text-primary hover:underline cursor-pointer"
          >
            Reset filters
          </button>
        )}
      </div>

      {/* Scheme Grid */}
      {filtered.length === 0 ? (
        <div className="bg-surface-lowest border border-outline-variant rounded-[20px] p-10 text-center flex flex-col items-center gap-3">
          <p className="font-headline text-lg font-semibold text-on-surface">
            No schemes match your filters
          </p>
          <p className="text-sm text-on-surface-variant max-w-md">
            You can clear filters below, or enter &ldquo;{query || 'any new scheme name'}&rdquo; in the Discover &amp; Sync box above to pull it live from official .gov.in sources.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
            <button
              type="button"
              onClick={resetFilters}
              className="px-4 py-2 rounded-[10px] bg-primary text-on-primary text-xs font-semibold hover:bg-primary-container cursor-pointer"
            >
              Show all schemes
            </button>
            {query.trim().length >= 3 && (
              <button
                type="button"
                onClick={() => {
                  setDiscoverInput(query.trim());
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="px-4 py-2 rounded-[10px] bg-surface-low border border-outline-variant text-primary text-xs font-semibold hover:bg-surface-container cursor-pointer"
              >
                Discover &ldquo;{query.trim()}&rdquo;
              </button>
            )}
          </div>
        </div>
      ) : (
        <section
          aria-label="Scheme results"
          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5 items-stretch"
        >
          {filtered.map((scheme) => {
            const inDb = firestoreSchemeIds.has(scheme.id);
            return (
              <article
                key={scheme.id}
                className="bg-surface-lowest border border-outline-variant rounded-[20px] p-5 flex flex-col justify-between gap-4 h-full hover:border-outline transition-colors"
              >
                <div className="flex flex-col gap-2">
                  <div className="flex items-start justify-between gap-2">
                    <span
                      className={`text-xs font-semibold ${
                        scheme.level === 'central' ? 'text-primary' : 'text-secondary'
                      }`}
                    >
                      {scheme.stateLabel} · {scheme.sector}
                    </span>
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap shrink-0 ${
                        inDb
                          ? 'bg-success-container text-on-success-container'
                          : scheme.rulesStatus === 'ready'
                          ? 'bg-surface-low text-on-surface-variant'
                          : 'bg-warning-container text-on-warning-container'
                      }`}
                    >
                      {inDb ? 'Firestore DB' : scheme.rulesStatus === 'ready' ? 'Ready rules' : 'Check official'}
                    </span>
                  </div>
                  <h2 className="text-[17px] font-semibold text-on-surface leading-snug">
                    {scheme.name}
                  </h2>
                  <p className="text-sm text-on-surface-variant leading-relaxed">
                    {scheme.summary}
                  </p>
                  <p className="text-xs font-medium text-on-surface pt-1">
                    {scheme.benefitLine}
                  </p>
                </div>

                <footer className="flex items-center justify-between gap-2 pt-3 border-t border-outline-variant">
                  <a
                    href={scheme.portalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-primary text-xs font-semibold hover:underline min-w-0 truncate"
                  >
                    <span className="truncate">{scheme.portalLabel}</span>
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  </a>
                  <button
                    type="button"
                    onClick={() => onSelectSchemeAndPrepare(scheme.id, 'intake')}
                    className="px-3.5 py-2 rounded-[10px] bg-primary text-on-primary text-xs font-semibold hover:bg-primary-container transition-colors whitespace-nowrap shrink-0 cursor-pointer ks-focus"
                  >
                    Prepare now
                  </button>
                </footer>
              </article>
            );
          })}
        </section>
      )}
    </main>
  );
}
