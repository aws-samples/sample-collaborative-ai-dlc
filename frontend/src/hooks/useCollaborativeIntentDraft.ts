import { uiI18n } from '@/lib/i18n';
import { useEffect, useState, useCallback, useRef } from 'react';
import * as Y from 'yjs';
import { simpleDiffStringWithCursor } from 'lib0/diff';
import { useYjsDocument } from './useYjsDocument';
import { useAutoSave } from './useAutoSave';
import { saveCollaborativeProjection } from '../lib/collaborativeSave';
import { generateColor } from '../utils/colors';
import { seedYjsDocumentIfEmpty } from '../lib/yjsSeed';
import { intentsService, type Intent } from '../services/intents';
import type { AgentCli, CliModels } from '../services/projects';
import { AGENT_CLIS } from '../lib/agentCli';
import {
  AIDLC_SETTING_KEYS,
  normalizeAidlcSettings,
  type AidlcSettingValue,
} from '../lib/aidlcSettings';

// The collaboratively edited slice of a DRAFT intent. Clustered Yjs checkpoints
// the CRDT; debounced PATCH saves maintain the intent's business-data META row.
// Standalone Yjs relies on that META row when its idle documents are evicted.
// Shapes:
//   Y.Text 'title' / 'prompt'      — diff-based collaborative text
//   Y.Map  'config'                — LWW atomic-replace selection state:
//     scope: string                — scope name or composed-grid label
//     composedGrid: JSON string    — {stageId: EXECUTE|SKIP} or absent
//     skipStageIds: JSON string    — string[] or absent
//     cliModel.<cli>: string       — native drafts only: the model of that CLI
//   Y.Map  'aidlcSettings'         — LWW per SETTING KEY: settingKey -> scalar
//     override. An absent entry follows the pinned scope's own default. Per-key
//     rather than one atomic blob so two members changing DIFFERENT settings
//     concurrently both survive, which is the same resolution
//     useCollaborativeStructuredAnswer's selections map already uses.
export interface IntentDraftState {
  title: string;
  prompt: string;
  scope: string | null;
  composedGrid: Record<string, 'EXECUTE' | 'SKIP'> | null;
  // The stock scope a composed grid runs on. Collaborative like the grid
  // itself: it decides which settings the whole team is offered, and the API
  // verifies it before any plan reads it.
  policyScope: string | null;
  skipStageIds: string[] | null;
  // The per-intent AI-DLC settings the TEAM has chosen: the overrides on top of
  // the pinned scope's defaults. Ordinary collaborative selection state, like
  // `scope` — not a server answer republished into the document, so there is
  // nothing here to order against a response in flight.
  aidlcSettings: Record<string, AidlcSettingValue> | null;
  // Conversation language tag for agent prose (#784). LWW in `config` like
  // `scope`. '' in the document means explicitly cleared (the save sends null);
  // an ABSENT key means the draft never had one and the save omits the field.
  conversationLanguage: string | null;
  // The model per CLI of a NATIVE draft, LWW per CLI in `config`. Like the
  // language: '' in the document means explicitly removed (the save sends
  // null for that CLI), and an absent key means the draft never had one. Always
  // empty for a platform draft, whose document never gets these keys.
  cliModels: CliModels;
}

const AIDLC_SETTINGS_MAP = 'aidlcSettings';
const cliModelKey = (cli: AgentCli) => `cliModel.${cli}`;

const readAidlcSettings = (doc: Y.Doc): Record<string, AidlcSettingValue> | null => {
  const entries = [...doc.getMap<AidlcSettingValue>(AIDLC_SETTINGS_MAP).entries()].filter(
    ([, value]) => value !== undefined && value !== null,
  );
  return entries.length ? Object.fromEntries(entries) : null;
};

const readCliModels = (config: Y.Map<unknown>): CliModels => {
  const models: CliModels = {};
  for (const cli of AGENT_CLIS) {
    const model = config.get(cliModelKey(cli));
    if (typeof model === 'string' && model) models[cli] = model;
  }
  return models;
};

const parseJson = <T>(raw: unknown): T | null => {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

const readConfig = (
  config: Y.Map<unknown>,
): Omit<IntentDraftState, 'title' | 'prompt' | 'aidlcSettings'> => {
  const scope = config.get('scope');
  const policyScope = config.get('policyScope');
  const conversationLanguage = config.get('conversationLanguage');
  return {
    scope: typeof scope === 'string' && scope ? scope : null,
    composedGrid: parseJson<Record<string, 'EXECUTE' | 'SKIP'>>(config.get('composedGrid')),
    policyScope: typeof policyScope === 'string' && policyScope ? policyScope : null,
    skipStageIds: parseJson<string[]>(config.get('skipStageIds')),
    conversationLanguage:
      typeof conversationLanguage === 'string' && conversationLanguage
        ? conversationLanguage
        : null,
    cliModels: readCliModels(config),
  };
};

export function useCollaborativeIntentDraft(
  projectId: string,
  intentId: string | null,
  userName: string,
) {
  const {
    doc,
    synced,
    awareness,
    remoteUsers,
    setCursor,
    localRevision,
    flushDocument,
    beforeDisconnect,
  } = useYjsDocument(
    intentId ? `intent-draft-${intentId}` : null,
    userName,
    generateColor(userName),
    intentId ? { intentId, projectId } : undefined,
  );
  const [state, setState] = useState<IntentDraftState>({
    title: '',
    prompt: '',
    scope: null,
    composedGrid: null,
    policyScope: null,
    skipStageIds: null,
    aidlcSettings: null,
    conversationLanguage: null,
    cliModels: {},
  });
  const seededRef = useRef(false);
  // The documents of NATIVE drafts. A native intent has no stage plan, so its
  // save carries none of the plan inputs: the API refuses each of them by name
  // on a native draft, even as null. Recorded when the document is seeded from
  // the intent, which is also what first allows a save. Keyed by the document
  // for the reason `hadSettingsRef` below is.
  const nativeDocsRef = useRef(new WeakSet<Y.Doc>());
  const businessDocsRef = useRef(new WeakSet<Y.Doc>());
  // A conversation language the server refused to store (#784): the API saves
  // the rest of the draft and names the tag it dropped. Kept until a member
  // picks the language again, so nobody starts the run on a language the page
  // no longer shows.
  const [conversationLanguageRejection, setRejectionState] = useState<{
    tag: string;
    reason: string;
  } | null>(null);
  // Written together with the state, not on render: Start reads it right after
  // `flushDraft` resolves, before React has rendered the save's state update.
  const languageRejectionRef = useRef<{ tag: string; reason: string } | null>(null);
  const setConversationLanguageRejection = useCallback(
    (rejection: { tag: string; reason: string } | null) => {
      languageRejectionRef.current = rejection;
      setRejectionState(rejection);
    },
    [],
  );
  useEffect(() => setConversationLanguageRejection(null), [doc, setConversationLanguageRejection]);
  // Sticky, PER DOCUMENT: has this draft ever had a per-intent setting? A
  // release that authors none never puts a key in the map, so this stays false
  // and the save body omits `aidlcSettings` entirely — which is the request
  // every pre-2.11 draft already sends, byte for byte. It latches on the first
  // key seen from any source (the seed, this member, a peer) so clearing the
  // LAST override still sends `null` and still clears the stored one.
  //
  // Keyed by the document because a save OUTLIVES it: the revision read is
  // awaited before the payload is taken, so a retiring draft's save can read
  // this after the page has moved to another draft. A single flag would then
  // answer for the document now on screen and drop the retiring document's
  // settings — or its explicit `null` — from its own final PATCH.
  const hadSettingsRef = useRef(new WeakMap<Y.Doc, boolean>());
  const [hydratedDoc, setHydratedDoc] = useState<Y.Doc | null>(null);

  useEffect(() => {
    if (!doc) return;
    seededRef.current = false;
    const titleText = doc.getText('title');
    const promptText = doc.getText('prompt');
    const config = doc.getMap('config');
    const settings = doc.getMap(AIDLC_SETTINGS_MAP);
    const update = () => {
      const aidlcSettings = readAidlcSettings(doc);
      if (aidlcSettings) hadSettingsRef.current.set(doc, true);
      setState({
        title: titleText.toString(),
        prompt: promptText.toString(),
        ...readConfig(config),
        aidlcSettings,
      });
    };
    titleText.observe(update);
    promptText.observe(update);
    config.observe(update);
    settings.observe(update);
    update();
    return () => {
      titleText.unobserve(update);
      promptText.unobserve(update);
      config.unobserve(update);
      settings.unobserve(update);
    };
  }, [doc]);

  // Hydrate the CRDT from the persisted intent — ONLY when the doc is still
  // empty, so peers' live edits are never overwritten by a stale row.
  const initFromIntent = useCallback(
    (intent: Intent) => {
      if (!doc || !synced) return;
      const existingConfig = doc.getMap('config');
      if (
        !intent.configurationPending &&
        (businessDocsRef.current.has(doc) || existingConfig.get('configurationPending') === true)
      ) {
        // Initial configuration does not replace the shared title or prompt.
        // The marker survives a remount or a lost configuration response.
        doc.transact(() => {
          if (intent.scope && !existingConfig.has('scope'))
            existingConfig.set('scope', intent.scope);
          if (intent.conversationLanguage?.tag && !existingConfig.has('conversationLanguage'))
            existingConfig.set('conversationLanguage', intent.conversationLanguage.tag);
          if (intent.engine === 'native') {
            nativeDocsRef.current.add(doc);
            for (const cli of AGENT_CLIS) {
              if (intent.cliModels?.[cli] && !existingConfig.has(cliModelKey(cli)))
                existingConfig.set(cliModelKey(cli), intent.cliModels[cli]);
            }
          }
          existingConfig.delete('configurationPending');
        });
        businessDocsRef.current.delete(doc);
      }
      if (seededRef.current) return;
      if (intent.configurationPending) businessDocsRef.current.add(doc);
      seededRef.current = true;
      const native = intent.engine === 'native';
      if (native) nativeDocsRef.current.add(doc);
      seedYjsDocumentIfEmpty(doc, (seed) => {
        if (intent.title) seed.getText('title').insert(0, intent.title);
        if (intent.prompt) seed.getText('prompt').insert(0, intent.prompt);
        const config = seed.getMap('config');
        if (intent.configurationPending) config.set('configurationPending', true);
        if (intent.scope) config.set('scope', intent.scope);
        if (intent.composedGrid) {
          config.set('composedGrid', JSON.stringify(intent.composedGrid));
          if (intent.policyScope) config.set('policyScope', intent.policyScope);
        }
        if (intent.skipStageIds?.length) {
          config.set('skipStageIds', JSON.stringify(intent.skipStageIds));
        }
        // Seeded like `scope`: the tag the intent snapshotted. Absent when the
        // intent has none, so the save keeps omitting the field.
        if (intent.conversationLanguage?.tag) {
          config.set('conversationLanguage', intent.conversationLanguage.tag);
        }
        // Seeded the same way, for a native draft only: the models the intent
        // snapshotted. A platform draft keeps the document it always had.
        if (native) {
          for (const cli of AGENT_CLIS) {
            const model = intent.cliModels?.[cli];
            if (model) config.set(cliModelKey(cli), model);
          }
        }
        // Seeded INSIDE the empty-document seed, exactly like `scope`. Hydrating
        // out of band would make a mount a local edit: the observer would bump
        // the revision and the autosave would write a draft nobody touched.
        if (intent.aidlcSettings) {
          const seeded = seed.getMap<AidlcSettingValue>(AIDLC_SETTINGS_MAP);
          for (const key of AIDLC_SETTING_KEYS) {
            const value = intent.aidlcSettings[key];
            if (value !== undefined && value !== null) seeded.set(key, value);
          }
        }
      });
      setHydratedDoc(doc);
    },
    [doc, synced],
  );

  const setYText = useCallback(
    (name: 'title' | 'prompt', text: string, cursorPos?: number) => {
      if (!doc) return;
      const yText = doc.getText(name);
      const current = yText.toString();
      if (current === text) return;
      const diff = simpleDiffStringWithCursor(current, text, cursorPos ?? text.length);
      doc.transact(() => {
        if (diff.remove > 0) yText.delete(diff.index, diff.remove);
        if (diff.insert) yText.insert(diff.index, diff.insert);
      });
    },
    [doc],
  );

  const setTitle = useCallback(
    (text: string, cursorPos?: number) => setYText('title', text, cursorPos),
    [setYText],
  );
  const setPrompt = useCallback(
    (text: string, cursorPos?: number) => setYText('prompt', text, cursorPos),
    [setYText],
  );

  // Selection state — last-writer-wins atomic replace per key (the same
  // pattern as useCollaborativeStructuredAnswer's selections map).
  const setScope = useCallback(
    (scope: string) => {
      doc?.getMap('config').set('scope', scope);
    },
    [doc],
  );
  // The grid and the scope whose policy it keeps are set TOGETHER, in one
  // transaction: a grid without its base scope resolves no policy and no
  // settings at all, so a peer must never observe that intermediate state.
  const setComposedGrid = useCallback(
    (grid: Record<string, 'EXECUTE' | 'SKIP'> | null, policyScope: string | null = null) => {
      if (!doc) return;
      const config = doc.getMap('config');
      doc.transact(() => {
        if (grid && Object.keys(grid).length) {
          config.set('composedGrid', JSON.stringify(grid));
          if (policyScope) config.set('policyScope', policyScope);
          // The grid absorbs redundant overlay skips (mirrors the server's
          // pruneSkipsForGrid): a skip of a stage the grid already excludes
          // would fail plan validation on every later recompute.
          const skips = parseJson<string[]>(config.get('skipStageIds'));
          if (skips?.length) {
            const pruned = skips.filter((id) => grid[id] === 'EXECUTE');
            if (pruned.length !== skips.length) {
              if (pruned.length) config.set('skipStageIds', JSON.stringify(pruned));
              else config.delete('skipStageIds');
            }
          }
        } else {
          config.delete('composedGrid');
          config.delete('policyScope');
        }
      });
    },
    [doc],
  );
  // Choose ONE setting, or follow the scope default again with `null`.
  // Synchronous and local, exactly like `setScope`: persistence is the
  // autosave's business and its failure already has a draft-level surface
  // shared with the title, the prompt and the scope. There is no pending state
  // and no per-setting promise, so there is no second operation for Start to
  // await — the existing `flushDraft` barrier covers it.
  const setAidlcSetting = useCallback(
    (key: string, value: AidlcSettingValue | null) => {
      if (!doc) return;
      const settings = doc.getMap<AidlcSettingValue>(AIDLC_SETTINGS_MAP);
      if (value === null) {
        if (settings.has(key)) settings.delete(key);
        return;
      }
      if (settings.get(key) !== value) settings.set(key, value);
    },
    [doc],
  );

  // Replace the whole override map in ONE transaction, writing only the keys
  // that actually differ so a no-op leaves the document — and therefore the
  // autosave — untouched. Used to prune the settings a new selection no longer
  // authors, and by the compose step to apply a proposal.
  const setAidlcSettings = useCallback(
    (next: Record<string, AidlcSettingValue> | null) => {
      if (!doc) return;
      const settings = doc.getMap<AidlcSettingValue>(AIDLC_SETTINGS_MAP);
      const changed = AIDLC_SETTING_KEYS.filter((key) => {
        const value = next?.[key];
        return value === undefined ? settings.has(key) : settings.get(key) !== value;
      });
      if (changed.length === 0) return;
      doc.transact(() => {
        for (const key of changed) {
          const value = next?.[key];
          if (value === undefined) settings.delete(key);
          else settings.set(key, value);
        }
      });
    },
    [doc],
  );

  // Drop the overrides the EFFECTIVE selection does not author, through the
  // shared rule the server runs on the same payload. Returns the keys it
  // withdrew so the page can name them; a selection that authors the same
  // settings changes nothing and writes nothing.
  const pruneAidlcSettings = useCallback(
    (authored: Record<string, AidlcSettingValue> | null | undefined) => {
      if (!doc) return [];
      const current = readAidlcSettings(doc);
      if (!current) return [];
      const { value, dropped } = normalizeAidlcSettings({ settings: current, authored });
      setAidlcSettings(value);
      return dropped;
    },
    [doc, setAidlcSettings],
  );

  // Accept a composed plan: the scope, the grid, the base scope its policy
  // comes from and the settings it proposed, in ONE local transaction. There is
  // nothing asynchronous to inspect and nothing partial to recover from — the
  // card is Applied when this commits, and the whole selection reaches the
  // server in one body under one CAS, so there is no ordering between
  // "persist the selection" and "record the settings".
  const applyComposedSelection = useCallback(
    ({
      scope,
      composedGrid = null,
      policyScope = null,
      aidlcSettings = null,
    }: {
      scope: string;
      composedGrid?: Record<string, 'EXECUTE' | 'SKIP'> | null;
      policyScope?: string | null;
      aidlcSettings?: Record<string, AidlcSettingValue> | null;
    }) => {
      if (!doc) return;
      const config = doc.getMap('config');
      const settings = doc.getMap<AidlcSettingValue>(AIDLC_SETTINGS_MAP);
      doc.transact(() => {
        config.set('scope', scope);
        if (composedGrid && Object.keys(composedGrid).length) {
          config.set('composedGrid', JSON.stringify(composedGrid));
          if (policyScope) config.set('policyScope', policyScope);
          else config.delete('policyScope');
          // The grid does not replace the per-intent skip overlay, so the
          // overlay is PRUNED against it rather than dropped — exactly what
          // `setComposedGrid` does, and the mirror of the server's
          // `pruneSkipsForGrid`. Dropping it made a stage the team had
          // excluded (an API-created deselection, or a gate-time skip) start
          // running again the moment a custom plan was accepted.
          const skips = parseJson<string[]>(config.get('skipStageIds'));
          if (skips?.length) {
            const pruned = skips.filter((id) => composedGrid[id] === 'EXECUTE');
            if (pruned.length !== skips.length) {
              if (pruned.length) config.set('skipStageIds', JSON.stringify(pruned));
              else config.delete('skipStageIds');
            }
          }
        } else {
          config.delete('composedGrid');
          config.delete('policyScope');
          // A proposal that MATCHES a stock scope replaces the whole selection
          // with that scope, so an overlay the member built on the selection
          // they just replaced goes back to the scope's own stage set.
          config.delete('skipStageIds');
        }
        for (const key of AIDLC_SETTING_KEYS) {
          const value = aidlcSettings?.[key];
          if (value === undefined) settings.delete(key);
          else settings.set(key, value);
        }
      });
    },
    [doc],
  );

  // Choose the output language for this intent (#784), or clear it with null.
  // Callers only write a VALIDATED tag (or null): a half-typed tag in the
  // shared document would make every member's autosave 400 until it is fixed.
  // '' marks an explicit clear so the save sends `conversationLanguage: null`
  // instead of omitting the field.
  const setConversationLanguage = useCallback(
    (tag: string | null) => {
      if (!doc) return;
      setConversationLanguageRejection(null);
      const config = doc.getMap('config');
      const next = tag ?? '';
      if (config.get('conversationLanguage') === next) return;
      if (!tag && !config.has('conversationLanguage')) return;
      config.set('conversationLanguage', next);
    },
    [doc, setConversationLanguageRejection],
  );

  // Choose the model a native draft runs a CLI with, or the CLI's default with
  // null. '' marks an explicit removal so the save sends null for that CLI
  // instead of leaving it out, exactly like the language above.
  const setCliModel = useCallback(
    (cli: AgentCli, model: string | null) => {
      if (!doc) return;
      const config = doc.getMap('config');
      const key = cliModelKey(cli);
      const next = model ?? '';
      if (config.get(key) === next) return;
      if (!model && !config.has(key)) return;
      config.set(key, next);
    },
    [doc],
  );

  const setSkipStageIds = useCallback(
    (ids: string[] | null) => {
      if (!doc) return;
      const config = doc.getMap('config');
      if (ids?.length) config.set('skipStageIds', JSON.stringify(ids));
      else config.delete('skipStageIds');
    },
    [doc],
  );

  // Debounced PATCH persistence: the backend re-validates everything (scope,
  // grid, skips) against the pinned workflow; failures remain dirty and retry.
  const getSaveData = useCallback(() => {
    if (!doc || !synced || !intentId || !seededRef.current) return null;
    const config = doc.getMap('config');
    const cfg = readConfig(config);
    const title = doc.getText('title').toString().trim() || null;
    const prompt = doc.getText('prompt').toString().trim() || null;
    if (businessDocsRef.current.has(doc)) return { title, prompt };
    // OMITTED while the key has never existed, so older drafts keep sending
    // the body they always sent; '' (explicit clear) is sent as null.
    const conversationLanguage = config.has('conversationLanguage')
      ? { conversationLanguage: cfg.conversationLanguage }
      : {};
    if (nativeDocsRef.current.has(doc)) {
      // Only the CLIs whose model this draft has ever held, so a draft nobody
      // gave a model sends no `cliModels` at all.
      const cliModels = Object.fromEntries(
        AGENT_CLIS.filter((cli) => config.has(cliModelKey(cli))).map((cli) => [
          cli,
          cfg.cliModels[cli] ?? null,
        ]),
      );
      return {
        title,
        prompt,
        ...(Object.keys(cliModels).length ? { cliModels } : {}),
        ...conversationLanguage,
      };
    }
    return {
      title,
      prompt,
      ...(cfg.scope ? { scope: cfg.scope } : {}),
      composedGrid: cfg.composedGrid,
      // Only ever sent WITH a grid, and only when the selection actually has
      // one: the API refuses a base scope for a selection that names its scope
      // directly. A release that authors no setting has no base to resolve, so
      // it ignores the field on save instead of refusing it. Clearing the grid
      // clears the stored base in the same write.
      ...(cfg.composedGrid && cfg.policyScope ? { policyScope: cfg.policyScope } : {}),
      skipStageIds: cfg.skipStageIds,
      // Sent WITH the selection, never alone: the API validates the settings
      // against the selection in the same body and refuses a body that carries
      // one without the other. OMITTED for a draft that has never had a
      // setting, so an unpinned, 2.3.3, 2.8.2 or 2.9.0 draft keeps sending
      // exactly the body it sent before these settings existed.
      ...(hadSettingsRef.current.get(doc) ? { aidlcSettings: readAidlcSettings(doc) } : {}),
      ...conversationLanguage,
    };
  }, [doc, synced, intentId]);

  const save = useCallback(async () => {
    if (!intentId) return;
    return saveCollaborativeProjection({
      readVersion: () => intentsService.draftEditState(projectId, intentId),
      flush: flushDocument,
      readData: () => {
        const data = getSaveData();
        if (!data) throw new Error(uiI18n.t('useCollaborativeIntentDraft.draftIsNotReadyToSave'));
        return data;
      },
      write: async (data, version) => {
        const saved = await intentsService.update(projectId, intentId, {
          ...data,
          ifDraftRevision: version.draftRevision,
        });
        const rejected = data.conversationLanguage;
        if (saved?.conversationLanguageDropped && typeof rejected === 'string' && doc) {
          // Act only while the draft still holds the tag this save carried. A
          // member may have picked another language while the save was in
          // flight; that newer choice supersedes this rejection, so neither the
          // draft nor the Start guard is touched.
          const config = doc.getMap('config');
          if (config.get('conversationLanguage') === rejected) {
            // Show what the intent will actually run with.
            config.set('conversationLanguage', saved.conversationLanguage?.tag ?? '');
            setConversationLanguageRejection({
              tag: rejected,
              reason: saved.conversationLanguageDropped,
            });
          }
        }
      },
    });
  }, [projectId, intentId, flushDocument, getSaveData, doc, setConversationLanguageRejection]);

  const { flushLatest } = useAutoSave(getSaveData, save, [localRevision], {
    enabled: synced && !!intentId,
    skipInitial: true,
    resetKey: doc,
    beforeDisconnect,
  });

  return {
    ...state,
    synced,
    hydrated: hydratedDoc === doc,
    awareness,
    remoteUsers,
    titleText: doc.getText('title'),
    promptText: doc.getText('prompt'),
    setCursor,
    initFromIntent,
    setTitle,
    setPrompt,
    setScope,
    setComposedGrid,
    setSkipStageIds,
    setConversationLanguage,
    setCliModel,
    setAidlcSetting,
    setAidlcSettings,
    pruneAidlcSettings,
    applyComposedSelection,
    // Awaitable flush so Start can guarantee the last edits are persisted
    // before launching (the launch reads the META row, not the Yjs doc).
    flushDraft: flushLatest,
    conversationLanguageRejection,
    // Read after `flushDraft` resolves: the save that dropped the language may
    // have finished inside that flush, after the caller's render.
    isConversationLanguageRejected: () => languageRejectionRef.current !== null,
  };
}
