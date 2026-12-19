/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState, useCallback, useEffect, useRef } from 'react';
import { Home, LayoutGrid, Mic, ClipboardCheck, Loader2 } from 'lucide-react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { auth, googleProvider } from './firebase';
import {
  deleteUserSessionFromFirestore,
  loadUserSessionsFromFirestore,
  saveUserSessionToFirestore,
} from './utils/sessionStore';
import {
  discoverAndSyncScheme,
  loadSchemesFromFirestore,
  mergeSchemeCatalogs,
  syncCatalogToFirestore,
} from './utils/schemeCatalogStore';
import { AppHeader } from './components/AppHeader';
import { NoticeBar } from './components/NoticeBar';
import { HomeHubView } from './components/HomeHubView';
import { SchemeDirectoryView } from './components/SchemeDirectoryView';
import { GuidedIntakeView } from './components/GuidedIntakeView';
import { DocumentConfirmationView } from './components/DocumentConfirmationView';
import { ReadinessReportView } from './components/ReadinessReportView';
import { VoiceAssistantView } from './components/VoiceAssistantView';
import { PreparationWorkspaceView } from './components/PreparationWorkspaceView';
import { evaluateChecklist, fetchSchemesFromBackend } from './data/schemes';
import { getStrings } from './data/languages';
import type {
  AppView,
  ChatMessage,
  SchemeDefinition,
  UploadedDocumentState,
} from './types';

function buildSampleDocState(scheme: SchemeDefinition): UploadedDocumentState {
  return {
    fileName: scheme.sampleDoc.fileName,
    fileSize: scheme.sampleDoc.fileSize,
    mimeType: scheme.sampleDoc.fileName.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
    pagesLabel: scheme.sampleDoc.pages,
    isSample: true,
    excerptTitle: scheme.sampleDoc.excerptTitle,
    excerptLines: scheme.sampleDoc.excerptLines,
    fields: scheme.sampleDoc.fields.map((f) => ({ ...f })),
    confirmed: true,
    extractedAtLabel: 'Sample extract loaded',
  };
}

function getDefaultAnswers(scheme: SchemeDefinition): Record<string, number> {
  const initial: Record<string, number> = {};
  if (scheme.id === 'pm_kisan') {
    initial.state = 0;
    initial.land_proof = 0;
    initial.dbt = 1;
    initial.exclusion = 1;
  }
  return initial;
}

export default function App() {
  const [schemes, setSchemes] = useState<SchemeDefinition[]>([]);
  const [firestoreSchemeIds, setFirestoreSchemeIds] = useState<Set<string>>(() => new Set());
  const [schemesLoading, setSchemesLoading] = useState(true);
  const [schemesError, setSchemesError] = useState<string | null>(null);

  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);

  const [currentView, setCurrentView] = useState<AppView>('home');
  const [language, setLanguage] = useState('en');
  const [activeSchemeId, setActiveSchemeId] = useState('pm_kisan');
  const [directoryInitialQuery, setDirectoryInitialQuery] = useState('');
  const [answersByScheme, setAnswersByScheme] = useState<Record<string, Record<string, number>>>({});
  const [docByScheme, setDocByScheme] = useState<Record<string, UploadedDocumentState | null>>({});
  const [chatByScheme, setChatByScheme] = useState<Record<string, ChatMessage[]>>(() => ({
    pm_kisan: [
      {
        id: 'seed_u1',
        role: 'user',
        text: 'I want to prepare for PM-KISAN. Here is a PDF of my 7/12 land record.',
        timestamp: 'Sample session',
      },
      {
        id: 'seed_a1',
        role: 'assistant',
        text: 'Your sample 7/12 extract is loaded and shows 1.42 Hectares in Shirur, Pune. Please double-check the Joint Khata (#214) note before submitting, confirm Aadhaar-seeded DBT status with your bank branch, and keep your registered mobile active for official e-KYC on pmkisan.gov.in.',
        timestamp: 'Sample session',
      },
    ],
  }));

  const saveTimerRef = useRef<number | null>(null);

  // 1. Load schemes from Cloud Firestore merged with backend API seed catalog (/api/schemes)
  const loadSchemesCatalog = useCallback(async () => {
    setSchemesLoading(true);
    setSchemesError(null);
    try {
      const [backendLoaded, firestoreLoaded] = await Promise.all([
        fetchSchemesFromBackend().catch(() => [] as SchemeDefinition[]),
        loadSchemesFromFirestore(),
      ]);
      const merged = mergeSchemeCatalogs(backendLoaded, firestoreLoaded);
      if (merged.length === 0) {
        throw new Error('Unable to load schemes from Firestore or backend catalog.');
      }
      setFirestoreSchemeIds(new Set(firestoreLoaded.map((s) => s.id)));
      setSchemes(merged);
      const pmKisan = merged.find((s) => s.id === 'pm_kisan') ?? merged[0];
      setActiveSchemeId((prev) => (merged.some((s) => s.id === prev) ? prev : pmKisan.id));
      setAnswersByScheme((prev) =>
        Object.keys(prev).length > 0 ? prev : { [pmKisan.id]: getDefaultAnswers(pmKisan) }
      );
      setDocByScheme((prev) =>
        Object.keys(prev).length > 0 ? prev : { [pmKisan.id]: buildSampleDocState(pmKisan) }
      );
    } catch (err) {
      setSchemesError(err instanceof Error ? err.message : 'Unable to fetch scheme catalog.');
    } finally {
      setSchemesLoading(false);
    }
  }, []);

  const handleSyncBaseCatalog = useCallback(async () => {
    const written = await syncCatalogToFirestore(schemes, firestoreSchemeIds);
    setFirestoreSchemeIds(new Set(schemes.map((s) => s.id)));
    return written;
  }, [schemes, firestoreSchemeIds]);

  const handleDiscoverNewScheme = useCallback(
    async (schemeQuery: string, stateName?: string) => {
      const result = await discoverAndSyncScheme(schemeQuery, stateName);
      setSchemes((prev) => {
        const withoutDup = prev.filter((s) => s.id !== result.scheme.id);
        return [result.scheme, ...withoutDup];
      });
      if (result.persistedToFirestore) {
        setFirestoreSchemeIds((prev) => {
          const next = new Set(prev);
          next.add(result.scheme.id);
          return next;
        });
      }
      return result;
    },
    []
  );

  useEffect(() => {
    void loadSchemesCatalog();
  }, [loadSchemesCatalog]);

  // 2. Firebase Auth listener + optional Firestore hydration (session-only memory fallback when signed out)
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setAuthUser(user);
      setAuthReady(true);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!authReady || !authUser || !authUser.emailVerified) return;
    let cancelled = false;
    void loadUserSessionsFromFirestore()
      .then((saved) => {
        if (cancelled) return;
        const nextAnswers: Record<string, Record<string, number>> = {};
        for (const [schemeId, rec] of Object.entries(saved)) {
          nextAnswers[schemeId] = rec.answers;
        }
        if (Object.keys(nextAnswers).length > 0) {
          setAnswersByScheme((prev) => ({ ...prev, ...nextAnswers }));
        }
      })
      .catch((err) => {
        console.error('Firestore session hydrate failed, staying in session-only memory mode:', err);
      });
    return () => {
      cancelled = true;
    };
  }, [authReady, authUser]);

  const activeScheme = useMemo(
    () => schemes.find((s) => s.id === activeSchemeId) ?? schemes[0] ?? null,
    [schemes, activeSchemeId]
  );

  const activeAnswers = useMemo(
    () => (activeScheme ? answersByScheme[activeScheme.id] || {} : {}),
    [activeScheme, answersByScheme]
  );
  const activeDoc = activeScheme ? docByScheme[activeScheme.id] ?? null : null;
  const activeChat = activeScheme ? chatByScheme[activeScheme.id] || [] : [];

  const evaluatedChecklist = useMemo(
    () => (activeScheme ? evaluateChecklist(activeScheme, activeAnswers, activeDoc) : []),
    [activeScheme, activeAnswers, activeDoc]
  );

  // Debounced non-sensitive Firestore sync when signed in (no-op in session-only memory mode)
  useEffect(() => {
    if (!authReady || !authUser || !authUser.emailVerified || !activeScheme) return;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    const readyCount = evaluatedChecklist.filter((i) => i.status === 'ready').length;
    const totalCount = evaluatedChecklist.length;
    const docSummary = activeDoc?.confirmed
      ? `${activeDoc.fileName}: ${activeDoc.fields
          .slice(0, 2)
          .map((f) => `${f.label}=${f.value}`)
          .join(', ')}`
      : undefined;

    saveTimerRef.current = window.setTimeout(() => {
      void saveUserSessionToFirestore({
        schemeId: activeScheme.id,
        schemeName: activeScheme.name,
        language,
        answers: activeAnswers,
        docConfirmed: Boolean(activeDoc?.confirmed),
        docSummary,
        readyCount,
        totalCount,
        status:
          totalCount > 0 && readyCount >= totalCount && Boolean(activeDoc?.confirmed)
            ? 'ready_to_submit'
            : 'in_progress',
      }).catch((err) => {
        console.error('Firestore sync skipped (memory fallback active):', err);
      });
    }, 1500);

    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, [authReady, authUser, activeScheme, language, activeAnswers, activeDoc, evaluatedChecklist]);

  const t = getStrings(language);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [currentView]);

  const handleSignIn = useCallback(async () => {
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      console.error('Google sign-in dismissed or failed:', err);
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    try {
      await signOut(auth);
    } catch (err) {
      console.error('Sign out failed:', err);
    }
  }, []);

  const navigate = useCallback((view: AppView) => {
    setCurrentView(view);
  }, []);

  const handleSelectScheme = useCallback((schemeId: string) => {
    setActiveSchemeId(schemeId);
  }, []);

  const handleSelectSchemeAndPrepare = useCallback(
    (schemeId: string, destination: AppView = 'intake') => {
      setActiveSchemeId(schemeId);
      setCurrentView(destination);
    },
    []
  );

  const handleSearchToDirectory = useCallback((query: string) => {
    setDirectoryInitialQuery(query);
    setCurrentView('directory');
  }, []);

  const handleAnswerChange = useCallback(
    (questionId: string, optionIndex: number) => {
      if (!activeScheme) return;
      setAnswersByScheme((prev) => ({
        ...prev,
        [activeScheme.id]: {
          ...(prev[activeScheme.id] || {}),
          [questionId]: optionIndex,
        },
      }));
    },
    [activeScheme]
  );

  const handleSetDoc = useCallback(
    (doc: UploadedDocumentState | null) => {
      if (!activeScheme) return;
      setDocByScheme((prev) => ({ ...prev, [activeScheme.id]: doc }));
    },
    [activeScheme]
  );

  const handleLoadSampleDoc = useCallback(() => {
    if (!activeScheme) return;
    setDocByScheme((prev) => ({
      ...prev,
      [activeScheme.id]: buildSampleDocState(activeScheme),
    }));
  }, [activeScheme]);

  const handleUpdateFieldValue = useCallback(
    (fieldId: string, value: string) => {
      if (!activeScheme) return;
      setDocByScheme((prev) => {
        const current = prev[activeScheme.id];
        if (!current) return prev;
        return {
          ...prev,
          [activeScheme.id]: {
            ...current,
            fields: current.fields.map((f) =>
              f.id === fieldId ? { ...f, value, needsCheck: false } : f
            ),
          },
        };
      });
    },
    [activeScheme]
  );

  const handleToggleConfirmed = useCallback(
    (confirmed: boolean) => {
      if (!activeScheme) return;
      setDocByScheme((prev) => {
        const current = prev[activeScheme.id];
        if (!current) return prev;
        return {
          ...prev,
          [activeScheme.id]: { ...current, confirmed },
        };
      });
    },
    [activeScheme]
  );

  const handleAddChatMessage = useCallback(
    (msg: ChatMessage) => {
      if (!activeScheme) return;
      setChatByScheme((prev) => ({
        ...prev,
        [activeScheme.id]: [...(prev[activeScheme.id] || []), msg],
      }));
    },
    [activeScheme]
  );

  const handleClearSession = useCallback(() => {
    if (!activeScheme) return;
    setAnswersByScheme((prev) => ({ ...prev, [activeScheme.id]: {} }));
    setDocByScheme((prev) => ({ ...prev, [activeScheme.id]: null }));
    setChatByScheme((prev) => ({ ...prev, [activeScheme.id]: [] }));
    if (authUser?.emailVerified) {
      void deleteUserSessionFromFirestore(activeScheme.id).catch(() => {});
    }
  }, [activeScheme, authUser]);

  const handleStartNewCheck = useCallback(() => {
    if (!activeScheme) return;
    setAnswersByScheme((prev) => ({ ...prev, [activeScheme.id]: {} }));
    setDocByScheme((prev) => ({ ...prev, [activeScheme.id]: null }));
    if (authUser?.emailVerified) {
      void deleteUserSessionFromFirestore(activeScheme.id).catch(() => {});
    }
    setCurrentView('intake');
  }, [activeScheme, authUser]);

  if (schemesLoading || !activeScheme) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-surface text-on-surface p-6 gap-3">
        {schemesError ? (
          <div className="max-w-md w-full bg-surface-lowest border border-outline-variant rounded-[20px] p-6 text-center flex flex-col items-center gap-3">
            <h1 className="font-headline text-lg font-semibold text-on-surface">
              Could not load scheme catalog from backend
            </h1>
            <p className="text-sm text-on-surface-variant">{schemesError}</p>
            <button
              type="button"
              onClick={() => void loadSchemesCatalog()}
              className="px-4 py-2 rounded-[10px] bg-primary text-on-primary text-xs font-semibold hover:bg-primary-container cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : (
          <>
            <Loader2 className="w-7 h-7 animate-spin text-primary" aria-hidden="true" />
            <p className="text-sm font-medium text-on-surface-variant">
              Loading Central &amp; State schemes from backend...
            </p>
          </>
        )}
      </div>
    );
  }

  const noticeCopy: { message: string; badge: string } = (() => {
    switch (currentView) {
      case 'directory':
        return {
          message:
            'Independent AI assistant — not a government website. Official scheme portals are linked below for verification.',
          badge: `${schemes.length} Backend Schemes`,
        };
      case 'intake':
        return {
          message:
            'No Aadhaar, bank numbers, or OTPs required — answer only what helps prepare your checklist.',
          badge: 'Guided Q&A mode',
        };
      case 'document':
        return {
          message:
            'Transient session only — uploaded documents are discarded after your readiness check and never stored.',
          badge: 'Zero-storage mode',
        };
      case 'report':
        return {
          message:
            'Independent preparation aid — not a government website. Does not determine final eligibility or guarantee approval.',
          badge: `Verified ${activeScheme.verifiedDate}`,
        };
      case 'voice':
        return {
          message:
            'Speak live or record in your own language to ask about schemes, missing papers, or document readiness. Never share Aadhaar or OTPs.',
          badge: 'Live Voice ready',
        };
      case 'workspace':
        return {
          message: t.disclaimer,
          badge: authUser ? 'Firestore synced' : 'Session-only memory',
        };
      default:
        return {
          message: t.disclaimer,
          badge: authUser ? 'Firestore synced' : t.disclaimerBadge,
        };
    }
  })();

  return (
    <div className="min-h-screen flex flex-col bg-surface text-on-surface pb-16 md:pb-0">
      <AppHeader
        currentView={currentView}
        language={language}
        activeSchemeShort={activeScheme.shortName}
        authUser={authUser}
        onSignIn={() => void handleSignIn()}
        onSignOut={() => void handleSignOut()}
        onLanguageChange={setLanguage}
        onNavigate={navigate}
        onStartNewCheck={handleStartNewCheck}
      />

      <NoticeBar message={noticeCopy.message} badgeText={noticeCopy.badge} />

      {currentView === 'home' && (
        <HomeHubView
          language={language}
          schemes={schemes}
          activeScheme={activeScheme}
          evaluatedChecklist={evaluatedChecklist}
          uploadedDoc={activeDoc}
          onNavigate={navigate}
          onSelectSchemeAndPrepare={handleSelectSchemeAndPrepare}
          onSearchToDirectory={handleSearchToDirectory}
          onClearSession={handleClearSession}
        />
      )}

      {currentView === 'directory' && (
        <SchemeDirectoryView
          schemes={schemes}
          firestoreSchemeIds={firestoreSchemeIds}
          isSignedIn={Boolean(authUser?.emailVerified)}
          initialQuery={directoryInitialQuery}
          onNavigate={navigate}
          onSelectSchemeAndPrepare={handleSelectSchemeAndPrepare}
          onSignIn={() => void handleSignIn()}
          onSyncBaseCatalog={handleSyncBaseCatalog}
          onDiscoverNewScheme={handleDiscoverNewScheme}
        />
      )}

      {currentView === 'intake' && (
        <GuidedIntakeView
          activeScheme={activeScheme}
          answers={activeAnswers}
          onAnswerChange={handleAnswerChange}
          onNavigate={navigate}
        />
      )}

      {currentView === 'document' && (
        <DocumentConfirmationView
          language={language}
          activeScheme={activeScheme}
          uploadedDoc={activeDoc}
          onSetDoc={handleSetDoc}
          onLoadSampleDoc={handleLoadSampleDoc}
          onUpdateFieldValue={handleUpdateFieldValue}
          onToggleConfirmed={handleToggleConfirmed}
          onNavigate={navigate}
        />
      )}

      {currentView === 'report' && (
        <ReadinessReportView
          language={language}
          activeScheme={activeScheme}
          evaluatedChecklist={evaluatedChecklist}
          uploadedDoc={activeDoc}
          onNavigate={navigate}
          onClearSession={handleClearSession}
        />
      )}

      {currentView === 'voice' && (
        <VoiceAssistantView
          language={language}
          activeScheme={activeScheme}
          evaluatedChecklist={evaluatedChecklist}
          onNavigate={navigate}
        />
      )}

      {currentView === 'workspace' && (
        <PreparationWorkspaceView
          language={language}
          schemes={schemes}
          activeScheme={activeScheme}
          evaluatedChecklist={evaluatedChecklist}
          uploadedDoc={activeDoc}
          chatMessages={activeChat}
          onSelectScheme={handleSelectScheme}
          onAddChatMessage={handleAddChatMessage}
          onNavigate={navigate}
          onLoadSampleDoc={handleLoadSampleDoc}
          onUpdateFieldValue={handleUpdateFieldValue}
          onDiscardDoc={() => handleSetDoc(null)}
        />
      )}

      <footer className="border-t border-outline-variant bg-surface-lowest mt-8 no-print">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-3 text-xs text-on-surface-variant">
          <span>
            KaamSetu · Independent preparation assistant for Central &amp; State schemes in India.
          </span>
          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={() => navigate('directory')}
              className="hover:text-primary font-medium cursor-pointer"
            >
              Scheme Directory
            </button>
            <button
              type="button"
              onClick={() => navigate('workspace')}
              className="hover:text-primary font-medium cursor-pointer"
            >
              Workspace
            </button>
            <button
              type="button"
              onClick={() => navigate('voice')}
              className="hover:text-primary font-medium cursor-pointer"
            >
              Voice Assistant
            </button>
            <button
              type="button"
              onClick={() => navigate('report')}
              className="hover:text-primary font-medium cursor-pointer"
            >
              Readiness Report
            </button>
          </div>
        </div>
      </footer>

      {/* Mobile-only 4-tab bottom navigation bar matching Stitch Native designs */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 inset-x-0 z-40 h-14 bg-surface-lowest border-t border-outline-variant grid grid-cols-4 no-print"
      >
        {(
          [
            { view: 'home', label: t.navHome, Icon: Home },
            { view: 'directory', label: t.navDirectory, Icon: LayoutGrid },
            { view: 'voice', label: t.navVoice, Icon: Mic },
            { view: 'report', label: t.navReport, Icon: ClipboardCheck },
          ] as const
        ).map(({ view, label, Icon }) => {
          const isActive =
            currentView === view || (view === 'report' && (currentView === 'document' || currentView === 'intake'));
          return (
            <button
              key={view}
              type="button"
              onClick={() => navigate(view)}
              aria-current={isActive ? 'page' : undefined}
              className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                isActive ? 'text-primary' : 'text-on-surface-variant'
              }`}
            >
              <Icon className="w-5 h-5" aria-hidden="true" />
              <span className="truncate max-w-[72px]">{label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
