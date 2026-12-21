import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAppDataDir, listRecentConversations, resolveConversationId, parseSessionData, exportTranscript } from '../../lib/session-parser.mjs';
import { startNativeIntegration } from '../../lib/native-host.mjs';
import { serveRuntime, startParentWatchdog } from '../../lib/runtime-control.mjs';
import { inspectPendingInstallRecovery, installationPaths, markHostManagedSidecar } from '../../lib/lifecycle.mjs';
import { createSettingsStore } from '../../lib/settings.mjs';
import { clearAutoRelaunchAttempt, configureLaunchers, hasCustomLauncher, isRemoteSshEnvironment, manualLaunchCommand, maybePromptPostUpdateRelaunch, scheduleRelaunchWithDebugPort } from '../../lib/launcher.mjs';
import { inspectRunningColdStartHost, markColdStartConnected, maybeReopenColdStart } from '../../lib/cold-start-reopen.mjs';
import { startSidecarWebUi } from '../../lib/sidecar-ui.mjs';
import { DEFAULT_PROXY_BYPASS } from '../../lib/proxy.mjs';
import { checkForUpdates } from '../../lib/updates.mjs';
import { createCompatibilityRecoveryCoordinator, reconcileInstallRecovery, startUpdate, updateStatus } from '../../lib/update-manager.mjs';

export { getAppDataDir, listRecentConversations, resolveConversationId, parseSessionData, exportTranscript };

const PLUGIN_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

function readOnDiskInstalledVersion(installDir) {
  let pluginVersion = null;
  let packageVersion = null;
  try {
    const parsed = JSON.parse(readFileSync(join(installDir, 'plugin.json'), 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version) pluginVersion = parsed.version;
  } catch {}
  try {
    const parsed = JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version) packageVersion = parsed.version;
  } catch {}
  if (pluginVersion && packageVersion && pluginVersion !== packageVersion) return null;
  return pluginVersion || packageVersion;
}

function isPluginEnabledInConfig(configPath) {
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    return parsed?.plugins?.['agy-max']?.enabled === true;
  } catch {
    return false;
  }
}

export async function waitForStartupInstallRecovery(paths, {
  loadedVersion = PLUGIN_VERSION,
  timeoutMs = 4000,
  pollIntervalMs = 100,
  inspectRecovery = inspectPendingInstallRecovery,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now
} = {}) {
  const deadline = now() + timeoutMs;
  while (now() < deadline && inspectRecovery(paths).needsRollback) {
    await sleep(pollIntervalMs);
  }
  const stillPending = inspectRecovery(paths).needsRollback;
  if (!isPluginEnabledInConfig(paths.config)) {
    return { shouldExit: true, reason: 'disabled', stillPending };
  }
  const diskVersion = readOnDiskInstalledVersion(paths.installed);
  if (!diskVersion || diskVersion !== loadedVersion) {
    return { shouldExit: true, reason: 'version-mismatch', diskVersion, loadedVersion, stillPending };
  }
  return { shouldExit: false, reason: 'ok', diskVersion, loadedVersion, stillPending };
}

function isMain() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!process.argv[1]) return false;
  const canonical = path => {
    let absolute = resolve(path);
    try { absolute = realpathSync.native(absolute); } catch {}
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  };
  return canonical(fileURLToPath(import.meta.url)) === canonical(process.argv[1]);
}

if (isMain()) {
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const entries = (process.env[key] || '').split(',').map(entry => entry.trim()).filter(Boolean);
    const seen = new Set(entries.map(entry => entry.toLowerCase()));
    process.env[key] = [...entries, ...DEFAULT_PROXY_BYPASS.split(',').filter(entry => !seen.has(entry))].join(',');
  }
  const paths = installationPaths();
  markHostManagedSidecar(true);
  const recovery = await reconcileInstallRecovery(paths.home).catch(() => ({ reason: 'unavailable' }));
  if (recovery.reason) console.warn('[update] 恢复记录或备份异常，已保留现有安装，请使用完整安装包覆盖修复', recovery.reason);
  if (recovery.scheduled) {
    const recoveryCheck = await waitForStartupInstallRecovery(paths, { loadedVersion: PLUGIN_VERSION });
    if (recoveryCheck.shouldExit) process.exit(0);
  }
  const settings = createSettingsStore();
  const remoteSsh = isRemoteSshEnvironment();
  let missingPortPolls = 0, shortcutsHealed = false, everConnectedDebugPort = false, shuttingDown = false, coldStartHandled = false;
  let cancelPostUpdatePrompt = null;
  const dismissPostUpdatePrompt = () => {
    try { cancelPostUpdatePrompt?.(); } catch {}
    cancelPostUpdatePrompt = null;
  };
  const version = PLUGIN_VERSION;
  const compatRecovery = createCompatibilityRecoveryCoordinator({
    currentVersion: version,
    home: paths.home,
    settings,
    remoteSsh,
    onStatus: message => console.log(`[${new Date().toISOString()}] ${message}`),
    onCheckResult: snap => { void stop?.syncCompatNotice?.({ updateCheck: snap }).catch(() => {}); }
  });
  const stop = startNativeIntegration({
    parseSessionData,
    settings,
    onStatus: message => console.log(`[${new Date().toISOString()}] ${message}`),
    onCompatibilityError(info) {
      void compatRecovery.report(info).then(res => {
        if (res && res.action && res.action !== 'skip') {
          void stop.syncCompatNotice?.().catch(() => {});
        }
      }, () => {});
    },
    onCompatibilityRecovered() {
      compatRecovery.reset();
    },
    onDebugPortReady() {
      everConnectedDebugPort = true;
      missingPortPolls = 0;
      dismissPostUpdatePrompt();
      try { clearAutoRelaunchAttempt(paths.data); } catch {}
      try { markColdStartConnected(paths.data); } catch {}
    },
    onMissingDebugPort() {
      if (shuttingDown || remoteSsh || everConnectedDebugPort) return;
      const current = settings.get();
      if (current.enabled === false) return;
      missingPortPolls++;
      const detectedAt = Date.now();
      if (!shortcutsHealed) {
        shortcutsHealed = true;
        if (!hasCustomLauncher(paths.data)) {
          try { configureLaunchers({ home: paths.home, dataDir: paths.data }); } catch {}
        }
      }
      if (missingPortPolls === 1 && !coldStartHandled) {
        const coldRes = maybeReopenColdStart({
          dataDir: paths.data,
          installDir: paths.installed,
          enabled: true,
          coldStartReopen: current.coldStartReopen !== false,
          home: paths.home,
          now: detectedAt
        });
        if (coldRes?.reopened) {
          coldStartHandled = true;
          return;
        }
      }
      if (coldStartHandled) return;
      if (missingPortPolls >= 3) {
        const promptRes = maybePromptPostUpdateRelaunch({
          dataDir: paths.data,
          installDir: paths.installed,
          language: current.language || 'zh-CN',
          home: paths.home,
          defaultMode: 'silent',
          inspectHost: inspectRunningColdStartHost
        });
        if (typeof promptRes?.cancel === 'function') {
          dismissPostUpdatePrompt();
          cancelPostUpdatePrompt = promptRes.cancel;
        }
      }
    }
  });
  const closeWebUi = await startSidecarWebUi({
    version,
    getStatus: async () => {
      const current = settings.get();
      const health = await stop.health();
      return {
        healthy: health.healthy,
        sidecarReady: true,
        compatibilityError: health.compatibilityError || '',
        needsReload: health.needsReload === true,
        clientVersion: health.clientVersion || '',
        connected: Boolean(health.connected),
        enabled: current.enabled !== false,
        language: current.language || 'zh-CN',
        platform: process.platform,
        mode: remoteSsh ? 'remote' : 'local',
        manualCommand: remoteSsh ? '' : manualLaunchCommand({ home: paths.home }),
        update: updateStatus(paths.home, { recoveryScheduled: (await reconcileInstallRecovery(paths.home)).scheduled })
      };
    },
    onToggle: async ({ enabled } = {}) => {
      const prev = settings.get();
      const next = settings.set({ enabled: Boolean(enabled) });
      // The host syncs plugin rules/hooks and tells loaded plugins, as for a change made in a window.
      try { stop.settingsChanged?.(prev, { enabled: next.enabled }); } catch {}
      void stop.check?.();
      const health = await stop.health();
      if (next.enabled && !remoteSsh && !health.portReachable) {
        const launched = scheduleRelaunchWithDebugPort({ dataDir: paths.data, home: paths.home });
        return { enabled: true, relaunching: Boolean(launched?.scheduled !== false) };
      }
      return { enabled: Boolean(next.enabled), relaunching: false };
    },
    onRelaunch: () => remoteSsh ? { scheduled: false, reason: 'remote' } : scheduleRelaunchWithDebugPort({ dataDir: paths.data, home: paths.home }),
    onCheckUpdate: () => checkForUpdates({ currentVersion: version, home: paths.home }),
    onInstallUpdate: ({ version: expectedVersion } = {}) => startUpdate({ currentVersion: version, expectedVersion, home: paths.home }),
    onUpdateStatus: async () => updateStatus(paths.home, { recoveryScheduled: (await reconcileInstallRecovery(paths.home)).scheduled })
  }).catch(error => {
    console.error('Sidecar Web UI startup failed:', error);
    return async () => {};
  });
  let stopping;
  let stopWatchdog = () => {};
  function shutdown(options) {
    shuttingDown = true;
    compatRecovery.dispose();
    stopWatchdog();
    dismissPostUpdatePrompt();
    stopping ??= Promise.resolve().then(async () => {
      try { await stop(options); } finally { await closeWebUi(); }
    });
    return stopping;
  }

  let closeRuntime;
  try {
    closeRuntime = await serveRuntime({
      directory: join(paths.data, 'runtime'),
      version,
      stop: shutdown,
      health: async () => ({ ...await stop.health(), sidecarReady: true })
    });
  } catch (error) {
    await shutdown();
    throw error;
  }

  const exitCleanly = () => {
    void shutdown().finally(closeRuntime).then(() => process.exit(0), error => {
      console.error('Sidecar shutdown failed:', error);
      process.exit(1);
    });
  };
  stopWatchdog = startParentWatchdog({ onOrphan: exitCleanly });

  for (const event of ['SIGINT', 'SIGTERM']) {
    process.on(event, exitCleanly);
  }
}
