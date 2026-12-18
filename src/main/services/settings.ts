import { userInfo } from 'node:os';
import type { AppSettings, AppSettingsPatch } from '@shared/types/settings';
import { DEFAULT_ASK_KEYS, DEFAULT_COMPUTER_KEYS, DEFAULT_DICTATE_KEYS, parseHoldKeys, sameHoldKeys } from '@shared/voice-anywhere';
import { all, run, transaction } from '../db/client';
import { bus } from '../lib/events';
import { openSecret, sealSecret } from '../lib/secrets';
import { paths } from '../system/paths';

type StoredSettings = Omit<AppSettings, 'hasHfToken'> & { hfToken: string };

function defaults(): StoredSettings {
  let name = 'there';
  try {
    name = userInfo().username || name;
  } catch {
    // ignore
  }
  return {
    userName: name,
    personalPreferences: '',
    theme: 'dark',
    accent: '#D97757',
    chatFont: 'default',
    sendWithEnter: true,
    showGenerationStats: true,
    smoothStreaming: true,
    smoothFadeMs: 700,
    smoothStaggerMs: 35,
    smoothBlurPx: 6,
    smoothRisePx: 4,
    smoothUnit: 'word',
    smoothPace: 0,
    smoothFadeStartColor: '#737373',
    autoTitle: true,
    followUps: false,
    artifacts: true,
    inlineVisualizations: false,
    inlineImages: false,
    defaultModel: null,
    defaultContextLength: 16384,
    jitLoad: true,
    idleUnloadMinutes: 30,
    maxLoadedModels: 1,
    modelsDir: paths().defaultModelsDir,
    extraModelDirs: [],
    scanHfCache: true,
    scanLmStudio: true,
    hfToken: '',
    activeRuntimeId: null,
    concurrentDownloads: 1,
    onboardingDone: false,
    coworkPermissionMode: 'ask',
    coworkMaxSteps: 40,
    coworkWebAccess: true,
    coworkNotifications: true,
    webSearchProvider: 'duckduckgo',
    searxngUrl: '',
    recentFolders: [],
    codeMode: 'code',
    codeAutoAcceptEdits: false,
    codeUseWorktrees: true,
    codeMaxSteps: 80,
    terminalShell: 'auto',
    recentRepos: [],
    chatWebSearch: true,
    disabledSkills: [],
    disabledPlugins: [],
    memoryEnabled: true,
    searchPastChats: true,
    // Off by default: this runs an extra summarization pass on the user's own GPU after each chat.
    generateMemoryFromChats: false,
    memorySensitiveTopics: false,
    chatReferenceEnabled: true,
    runInBackground: true,
    // Ctrl+Alt+Space belongs to Claude Desktop's quick entry, which people often run alongside.
    quickEntryShortcut: 'Alt+Shift+Space',
    voiceModel: 'ggml-base.bin',
    voiceLanguage: 'auto',
    embeddingModel: null,
    imageModel: '',
    imageEncoder: '',
    imageFreeVram: true,
    autoUpdateCheck: true,
    voiceReplies: false,
    voiceReplyVoice: '',
    ttsEngine: 'system',
    piperVoice: 'en_US-amy-medium',
    voiceStreaming: true,
    // Off by default: a keyboard hook and a microphone that answer from any app are something to opt into.
    voiceAnywhere: false,
    voiceDictateKeys: DEFAULT_DICTATE_KEYS,
    voiceAskKeys: DEFAULT_ASK_KEYS,
    voiceComputerKeys: DEFAULT_COMPUTER_KEYS,
    voiceInstructions: '',
    voiceConversationId: '',
    voiceTapToLock: true,
    voiceInsertMethod: 'paste',
    voiceCleanup: 'ai',
    voiceCleanupModel: null,
    voiceCleanupOnCpu: true,
    voiceAppTone: true,
    voiceDictionary: [],
    voiceMicDeviceId: '',
    voiceSounds: true,
    voiceSpeakAnswers: false,
    voiceHistory: true,
    voiceIgnoreFullscreen: true,
    // Off by default: ten more tool schemas are a real slice of a 16K context window, and browsing
    // on the user's own logged-in session is something to opt into rather than inherit.
    browserEnabled: false,
    approvalMode: 'manual',
    browserMaxSteps: 25,
    chatCommands: false,
    moduleCalls: true,
    moduleCallsPerMinute: 5,
    selfScheduling: true,
    // Off by default: it sends code to another company's server.
    // Off until it has been proven on the user's own models; the files hold conversation content in a derived form.
    kvCacheSave: false,
    kvCacheDays: 7,
    kvCacheMaxGB: 5,
    expertEnabled: false,
    expertModel: null,
    expertAskEachTime: true,
    expertMaxCalls: 5,
    pauseOnRepeatedCalls: true,
    autoCompact: true,
    autoCompactThreshold: 80,
    extensionTools: false,
    // Off by default: the model driving the real mouse and keyboard is something to opt into.
    computerUse: false,
    computerMaxSteps: 60,
    computerScreenMode: 'controls',
    computerMarks: true,
    computerCoordinates: 'auto',
    computerScreenshotWidth: 1280,
    computerHideWindow: true,
    computerPauseOnMouse: true,
    computerBlockedApps: ['KeePass', 'KeePassXC', '1Password', 'Bitwarden', 'LastPass', 'Dashlane', 'Keeper', 'Proton Pass', 'Enpass'],
    computerDisplay: 0,
    computerDecisionMode: 'llm',
    computerDecisionModel: null,
    computerDecisionConfidence: 40,
    computerDecisionGpu: true,
    // Off by default: it opens ports other programs on this computer can reach.
    apiServer: false,
    apiServerOllamaPort: 11434,
    apiServerLmStudioPort: 1234,
  };
}

const uniqueStrings = (values: string[], max = 500) => [...new Set(values.map((v) => String(v).trim()).filter(Boolean))].slice(0, max);

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(n)));

class SettingsService {
  private state: StoredSettings | null = null;

  private load(): StoredSettings {
    const base = defaults();
    const rows = all<{ key: string; value: string }>('SELECT key, value FROM settings');
    const record = base as unknown as Record<string, unknown>;
    for (const row of rows) {
      if (!(row.key in base)) continue;
      try {
        record[row.key] = JSON.parse(row.value);
      } catch {
        // keep default
      }
    }
    base.hfToken = openSecret(base.hfToken);
    return base;
  }

  private stored(): StoredSettings {
    if (!this.state) this.state = this.load();
    return this.state;
  }

  get(): AppSettings {
    const { hfToken, ...rest } = this.stored();
    return { ...rest, hasHfToken: hfToken.length > 0 };
  }

  hfToken(): string {
    return this.stored().hfToken;
  }

  update(patch: AppSettingsPatch): AppSettings {
    const next: StoredSettings = { ...this.stored() };
    const changes: Array<[string, unknown]> = [];
    const set = <K extends keyof StoredSettings>(key: K, value: StoredSettings[K]) => {
      next[key] = value;
      changes.push([key, key === 'hfToken' ? sealSecret(value as string) : value]);
    };

    if (patch.userName !== undefined) set('userName', patch.userName.trim().slice(0, 60));
    if (patch.personalPreferences !== undefined) set('personalPreferences', patch.personalPreferences.slice(0, 20_000));
    if (patch.theme !== undefined && ['dark', 'light', 'system'].includes(patch.theme)) set('theme', patch.theme);
    if (patch.accent !== undefined && /^#[0-9a-fA-F]{6}$/.test(patch.accent)) set('accent', patch.accent);
    if (patch.chatFont !== undefined && ['default', 'sans', 'system'].includes(patch.chatFont)) set('chatFont', patch.chatFont);
    if (patch.sendWithEnter !== undefined) set('sendWithEnter', !!patch.sendWithEnter);
    if (patch.showGenerationStats !== undefined) set('showGenerationStats', !!patch.showGenerationStats);
    if (patch.smoothStreaming !== undefined) set('smoothStreaming', !!patch.smoothStreaming);
    if (patch.smoothFadeMs !== undefined) set('smoothFadeMs', clamp(patch.smoothFadeMs, 100, 2500));
    if (patch.smoothStaggerMs !== undefined) set('smoothStaggerMs', clamp(patch.smoothStaggerMs, 0, 200));
    if (patch.smoothBlurPx !== undefined) set('smoothBlurPx', clamp(patch.smoothBlurPx, 0, 24));
    if (patch.smoothRisePx !== undefined) set('smoothRisePx', clamp(patch.smoothRisePx, 0, 20));
    if (patch.smoothPace !== undefined) set('smoothPace', clamp(patch.smoothPace, 0, 60));
    if (patch.smoothFadeStartColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(patch.smoothFadeStartColor)) set('smoothFadeStartColor', patch.smoothFadeStartColor);
    if (patch.smoothUnit !== undefined && ['word', 'char'].includes(patch.smoothUnit)) set('smoothUnit', patch.smoothUnit);
    if (patch.autoTitle !== undefined) set('autoTitle', !!patch.autoTitle);
    if (patch.followUps !== undefined) set('followUps', !!patch.followUps);
    if (patch.artifacts !== undefined) set('artifacts', !!patch.artifacts);
    if (patch.inlineVisualizations !== undefined) set('inlineVisualizations', !!patch.inlineVisualizations);
    if (patch.inlineImages !== undefined) set('inlineImages', !!patch.inlineImages);
    if (patch.defaultModel !== undefined) set('defaultModel', patch.defaultModel);
    if (patch.defaultContextLength !== undefined) set('defaultContextLength', clamp(patch.defaultContextLength, 512, 2_000_000));
    if (patch.jitLoad !== undefined) set('jitLoad', !!patch.jitLoad);
    if (patch.idleUnloadMinutes !== undefined) set('idleUnloadMinutes', clamp(patch.idleUnloadMinutes, 0, 24 * 60));
    if (patch.maxLoadedModels !== undefined) set('maxLoadedModels', clamp(patch.maxLoadedModels, 1, 8));
    if (patch.modelsDir !== undefined && patch.modelsDir.trim()) set('modelsDir', patch.modelsDir.trim());
    if (patch.extraModelDirs !== undefined) set('extraModelDirs', [...new Set(patch.extraModelDirs.map((d) => d.trim()).filter(Boolean))]);
    if (patch.scanHfCache !== undefined) set('scanHfCache', !!patch.scanHfCache);
    if (patch.scanLmStudio !== undefined) set('scanLmStudio', !!patch.scanLmStudio);
    if (patch.hfToken !== undefined) set('hfToken', patch.hfToken.trim());
    if (patch.activeRuntimeId !== undefined) set('activeRuntimeId', patch.activeRuntimeId);
    if (patch.concurrentDownloads !== undefined) set('concurrentDownloads', clamp(patch.concurrentDownloads, 1, 4));
    if (patch.onboardingDone !== undefined) set('onboardingDone', !!patch.onboardingDone);
    if (patch.coworkPermissionMode !== undefined && ['ask', 'auto-edits', 'plan'].includes(patch.coworkPermissionMode)) set('coworkPermissionMode', patch.coworkPermissionMode);
    if (patch.coworkMaxSteps !== undefined) set('coworkMaxSteps', clamp(patch.coworkMaxSteps, 5, 500));
    if (patch.coworkWebAccess !== undefined) set('coworkWebAccess', !!patch.coworkWebAccess);
    if (patch.coworkNotifications !== undefined) set('coworkNotifications', !!patch.coworkNotifications);
    if (patch.webSearchProvider !== undefined && ['duckduckgo', 'brave', 'searxng'].includes(patch.webSearchProvider)) set('webSearchProvider', patch.webSearchProvider);
    if (patch.searxngUrl !== undefined) set('searxngUrl', patch.searxngUrl.trim().replace(/\/+$/, ''));
    if (patch.recentFolders !== undefined) set('recentFolders', [...new Set(patch.recentFolders.map((d) => d.trim()).filter(Boolean))].slice(0, 8));
    if (patch.codeMode !== undefined && ['ask', 'plan', 'code'].includes(patch.codeMode)) set('codeMode', patch.codeMode);
    if (patch.codeAutoAcceptEdits !== undefined) set('codeAutoAcceptEdits', !!patch.codeAutoAcceptEdits);
    if (patch.codeUseWorktrees !== undefined) set('codeUseWorktrees', !!patch.codeUseWorktrees);
    if (patch.codeMaxSteps !== undefined) set('codeMaxSteps', clamp(patch.codeMaxSteps, 5, 500));
    if (patch.terminalShell !== undefined && ['auto', 'pwsh', 'powershell', 'cmd'].includes(patch.terminalShell)) set('terminalShell', patch.terminalShell);
    if (patch.recentRepos !== undefined) set('recentRepos', [...new Set(patch.recentRepos.map((d) => d.trim()).filter(Boolean))].slice(0, 10));
    if (patch.chatWebSearch !== undefined) set('chatWebSearch', !!patch.chatWebSearch);
    if (patch.disabledSkills !== undefined) set('disabledSkills', uniqueStrings(patch.disabledSkills));
    if (patch.disabledPlugins !== undefined) set('disabledPlugins', uniqueStrings(patch.disabledPlugins));
    if (patch.memoryEnabled !== undefined) set('memoryEnabled', !!patch.memoryEnabled);
    // chatReferenceEnabled is the authoritative setting. searchPastChats remains for backward compatibility
    // and is treated as an alias: if either is true, chat reference tools are available.
    if (patch.searchPastChats !== undefined) set('searchPastChats', !!patch.searchPastChats);
    if (patch.chatReferenceEnabled !== undefined) set('chatReferenceEnabled', !!patch.chatReferenceEnabled);
    if (patch.generateMemoryFromChats !== undefined) set('generateMemoryFromChats', !!patch.generateMemoryFromChats);
    if (patch.memorySensitiveTopics !== undefined) set('memorySensitiveTopics', !!patch.memorySensitiveTopics);
    if (patch.runInBackground !== undefined) set('runInBackground', !!patch.runInBackground);
    if (patch.quickEntryShortcut !== undefined) set('quickEntryShortcut', patch.quickEntryShortcut.trim().slice(0, 60));
    if (patch.voiceModel !== undefined && /^ggml-[\w.-]+\.bin$/.test(patch.voiceModel)) set('voiceModel', patch.voiceModel);
    if (patch.voiceLanguage !== undefined && /^(auto|[a-z]{2,3})$/.test(patch.voiceLanguage)) set('voiceLanguage', patch.voiceLanguage);
    if (patch.embeddingModel !== undefined) set('embeddingModel', patch.embeddingModel && patch.embeddingModel.providerId && patch.embeddingModel.modelId ? { providerId: patch.embeddingModel.providerId, modelId: patch.embeddingModel.modelId } : null);
    if (patch.imageModel !== undefined) set('imageModel', patch.imageModel.slice(0, 4096));
    if (patch.imageEncoder !== undefined) set('imageEncoder', patch.imageEncoder.slice(0, 4096));
    if (patch.imageFreeVram !== undefined) set('imageFreeVram', !!patch.imageFreeVram);
    if (patch.autoUpdateCheck !== undefined) set('autoUpdateCheck', !!patch.autoUpdateCheck);
    if (patch.voiceReplies !== undefined) set('voiceReplies', !!patch.voiceReplies);
    if (patch.voiceReplyVoice !== undefined) set('voiceReplyVoice', patch.voiceReplyVoice.trim().slice(0, 200));
    if (patch.ttsEngine !== undefined && ['system', 'piper'].includes(patch.ttsEngine)) set('ttsEngine', patch.ttsEngine);
    if (patch.piperVoice !== undefined && /^[\w-]{1,60}$/.test(patch.piperVoice)) set('piperVoice', patch.piperVoice);
    if (patch.voiceStreaming !== undefined) set('voiceStreaming', !!patch.voiceStreaming);
    if (patch.voiceAnywhere !== undefined) {
      set('voiceAnywhere', !!patch.voiceAnywhere);
      // It answers from any app, so it has to keep running when the window is closed.
      if (patch.voiceAnywhere && !next.runInBackground) set('runInBackground', true);
    }
    // Throws a sentence the Settings page shows when the keys cannot be used.
    if (patch.voiceDictateKeys !== undefined) set('voiceDictateKeys', parseHoldKeys(patch.voiceDictateKeys).label);
    if (patch.voiceAskKeys !== undefined) set('voiceAskKeys', parseHoldKeys(patch.voiceAskKeys).label);
    if (patch.voiceComputerKeys !== undefined) set('voiceComputerKeys', parseHoldKeys(patch.voiceComputerKeys).label);
    if (patch.voiceDictateKeys !== undefined || patch.voiceAskKeys !== undefined || patch.voiceComputerKeys !== undefined) {
      const [dictate, ask, computer] = [next.voiceDictateKeys, next.voiceAskKeys, next.voiceComputerKeys].map(parseHoldKeys);
      if (sameHoldKeys(dictate, ask) || sameHoldKeys(dictate, computer) || sameHoldKeys(ask, computer)) throw new Error('Dictate, Ask and Computer use need three different key combinations.');
    }
    if (patch.voiceInstructions !== undefined) set('voiceInstructions', String(patch.voiceInstructions).slice(0, 4000));
    if (patch.voiceConversationId !== undefined) set('voiceConversationId', String(patch.voiceConversationId).slice(0, 100));
    if (patch.voiceTapToLock !== undefined) set('voiceTapToLock', !!patch.voiceTapToLock);
    if (patch.voiceInsertMethod !== undefined && ['paste', 'type'].includes(patch.voiceInsertMethod)) set('voiceInsertMethod', patch.voiceInsertMethod);
    if (patch.voiceCleanup !== undefined && ['off', 'rules', 'ai'].includes(patch.voiceCleanup)) set('voiceCleanup', patch.voiceCleanup);
    if (patch.voiceCleanupModel !== undefined) set('voiceCleanupModel', patch.voiceCleanupModel && patch.voiceCleanupModel.providerId && patch.voiceCleanupModel.modelId ? { providerId: patch.voiceCleanupModel.providerId, modelId: patch.voiceCleanupModel.modelId } : null);
    if (patch.voiceCleanupOnCpu !== undefined) set('voiceCleanupOnCpu', !!patch.voiceCleanupOnCpu);
    if (patch.voiceAppTone !== undefined) set('voiceAppTone', !!patch.voiceAppTone);
    if (patch.voiceDictionary !== undefined) set('voiceDictionary', uniqueStrings(patch.voiceDictionary, 200).map((w) => w.slice(0, 60)));
    if (patch.voiceMicDeviceId !== undefined) set('voiceMicDeviceId', String(patch.voiceMicDeviceId).slice(0, 300));
    if (patch.voiceSounds !== undefined) set('voiceSounds', !!patch.voiceSounds);
    if (patch.voiceSpeakAnswers !== undefined) set('voiceSpeakAnswers', !!patch.voiceSpeakAnswers);
    if (patch.voiceHistory !== undefined) set('voiceHistory', !!patch.voiceHistory);
    if (patch.voiceIgnoreFullscreen !== undefined) set('voiceIgnoreFullscreen', !!patch.voiceIgnoreFullscreen);
    if (patch.browserEnabled !== undefined) set('browserEnabled', !!patch.browserEnabled);
    if (patch.approvalMode !== undefined && ['manual', 'auto', 'bypass'].includes(patch.approvalMode)) set('approvalMode', patch.approvalMode);
    if (patch.browserMaxSteps !== undefined) set('browserMaxSteps', clamp(patch.browserMaxSteps, 5, 200));
    if (patch.chatCommands !== undefined) set('chatCommands', !!patch.chatCommands);
    if (patch.moduleCalls !== undefined) set('moduleCalls', !!patch.moduleCalls);
    if (patch.moduleCallsPerMinute !== undefined) set('moduleCallsPerMinute', clamp(patch.moduleCallsPerMinute, 1, 60));
    if (patch.selfScheduling !== undefined) set('selfScheduling', !!patch.selfScheduling);
    if (patch.kvCacheSave !== undefined) set('kvCacheSave', !!patch.kvCacheSave);
    if (patch.kvCacheDays !== undefined) set('kvCacheDays', clamp(Math.round(patch.kvCacheDays), 0, 365));
    if (patch.kvCacheMaxGB !== undefined) set('kvCacheMaxGB', clamp(patch.kvCacheMaxGB, 0, 500));
    if (patch.expertEnabled !== undefined) set('expertEnabled', !!patch.expertEnabled);
    if (patch.expertModel !== undefined) set('expertModel', patch.expertModel && patch.expertModel.providerId && patch.expertModel.modelId ? { providerId: patch.expertModel.providerId, modelId: patch.expertModel.modelId } : null);
    if (patch.expertAskEachTime !== undefined) set('expertAskEachTime', !!patch.expertAskEachTime);
    if (patch.expertMaxCalls !== undefined) set('expertMaxCalls', clamp(Math.round(patch.expertMaxCalls), 1, 20));
    if (patch.pauseOnRepeatedCalls !== undefined) set('pauseOnRepeatedCalls', !!patch.pauseOnRepeatedCalls);
    if (patch.autoCompact !== undefined) set('autoCompact', !!patch.autoCompact);
    if (patch.autoCompactThreshold !== undefined) set('autoCompactThreshold', clamp(Math.round(patch.autoCompactThreshold), 40, 95));
    if (patch.extensionTools !== undefined) set('extensionTools', !!patch.extensionTools);
    if (patch.computerUse !== undefined) set('computerUse', !!patch.computerUse);
    if (patch.computerMaxSteps !== undefined) set('computerMaxSteps', clamp(patch.computerMaxSteps, 5, 300));
    if (patch.computerScreenMode !== undefined && ['controls', 'image'].includes(patch.computerScreenMode)) set('computerScreenMode', patch.computerScreenMode);
    if (patch.computerMarks !== undefined) set('computerMarks', !!patch.computerMarks);
    if (patch.computerCoordinates !== undefined && ['auto', 'pixels', 'normalized'].includes(patch.computerCoordinates)) set('computerCoordinates', patch.computerCoordinates);
    if (patch.computerScreenshotWidth !== undefined) set('computerScreenshotWidth', clamp(patch.computerScreenshotWidth, 640, 1920));
    if (patch.computerHideWindow !== undefined) set('computerHideWindow', !!patch.computerHideWindow);
    if (patch.computerPauseOnMouse !== undefined) set('computerPauseOnMouse', !!patch.computerPauseOnMouse);
    if (patch.computerBlockedApps !== undefined) set('computerBlockedApps', uniqueStrings(patch.computerBlockedApps, 100).map((a) => a.slice(0, 80)));
    if (patch.computerDisplay !== undefined) set('computerDisplay', clamp(patch.computerDisplay, 0, 15));
    if (patch.computerDecisionMode !== undefined && ['llm', 'hybrid', 'decision'].includes(patch.computerDecisionMode)) set('computerDecisionMode', patch.computerDecisionMode);
    if (patch.computerDecisionModel !== undefined) set('computerDecisionModel', typeof patch.computerDecisionModel === 'string' && patch.computerDecisionModel ? patch.computerDecisionModel : null);
    if (patch.computerDecisionConfidence !== undefined) set('computerDecisionConfidence', clamp(Math.round(patch.computerDecisionConfidence), 0, 90));
    if (patch.computerDecisionGpu !== undefined) set('computerDecisionGpu', !!patch.computerDecisionGpu);
    if (patch.apiServer !== undefined) set('apiServer', !!patch.apiServer);
    if (patch.apiServerOllamaPort !== undefined) set('apiServerOllamaPort', patch.apiServerOllamaPort === 0 ? 0 : clamp(patch.apiServerOllamaPort, 1024, 65535));
    if (patch.apiServerLmStudioPort !== undefined) set('apiServerLmStudioPort', patch.apiServerLmStudioPort === 0 ? 0 : clamp(patch.apiServerLmStudioPort, 1024, 65535));

    if (changes.length) {
      transaction(() => {
        for (const [key, value] of changes) {
          run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
        }
      });
      this.state = next;
      bus.emit('settings:changed', this.get());
    }
    return this.get();
  }
}

export const settings = new SettingsService();
