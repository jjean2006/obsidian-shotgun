import { App, TFile, TFolder, Vault, normalizePath } from "obsidian";
import { Conversation, ShotgunPluginSettings } from "../types";

export function isScopeExcludedPath(
  path: string,
  settings: ShotgunPluginSettings,
  configDir: string
): boolean {
  const cfgPrefix = `${normalizePath(configDir)}/`;
  const savePrefix = settings.vaultSavePath
    ? normalizePath(settings.vaultSavePath) + "/"
    : "";
  return (
    path.startsWith(cfgPrefix) ||
    (Boolean(savePrefix) && path.startsWith(savePrefix))
  );
}

export function isScopeExcludedFolder(
  folder: TFolder,
  settings: ShotgunPluginSettings,
  configDir: string
): boolean {
  const cfgDir = normalizePath(configDir);
  if (
    folder.name === cfgDir ||
    folder.path === cfgDir ||
    folder.path.startsWith(`${cfgDir}/`)
  ) {
    return true;
  }
  const savePrefix = settings.vaultSavePath
    ? normalizePath(settings.vaultSavePath)
    : "";
  return Boolean(
    savePrefix &&
      (folder.path === savePrefix || folder.path.startsWith(`${savePrefix}/`))
  );
}

export function getEligibleScopeFiles(
  app: App,
  settings: ShotgunPluginSettings
): TFile[] {
  return app.vault
    .getMarkdownFiles()
    .filter((f) => !isScopeExcludedPath(f.path, settings, app.vault.configDir));
}

export function getEligibleScopeFolders(
  app: App,
  settings: ShotgunPluginSettings
): Array<{ folder: TFolder; noteCount: number }> {
  const results: Array<{ folder: TFolder; noteCount: number }> = [];
  Vault.recurseChildren(app.vault.getRoot(), (item) => {
    if (!(item instanceof TFolder)) return;
    if (item.path === "/" || item.path === "") return;
    if (isScopeExcludedPath(`${item.path}/`, settings, app.vault.configDir)) return;

    let noteCount = 0;
    Vault.recurseChildren(item, (child) => {
      if (
        child instanceof TFile &&
        child.extension === "md" &&
        !isScopeExcludedPath(child.path, settings, app.vault.configDir)
      ) {
        noteCount++;
      }
    });
    if (noteCount > 0) {
      results.push({ folder: item, noteCount });
    }
  });
  results.sort((a, b) => a.folder.path.localeCompare(b.folder.path));
  return results;
}

export function resolveScopeFiles(
  app: App,
  conv: Conversation,
  settings: ShotgunPluginSettings
): TFile[] {
  const excluded = (p: string) => isScopeExcludedPath(p, settings, app.vault.configDir);

  if (conv.scope === "vault") {
    return getEligibleScopeFiles(app, settings);
  }
  if (conv.scope !== "note") {
    return [];
  }

  const set = new Map<string, TFile>();
  const targetPaths =
    conv.targetPaths && conv.targetPaths.length > 0
      ? conv.targetPaths
      : conv.associatedNotePath
      ? [conv.associatedNotePath]
      : [];

  for (const p of targetPaths) {
    const f = app.vault.getAbstractFileByPath(normalizePath(p));
    if (f instanceof TFile && f.extension === "md" && !excluded(f.path)) {
      set.set(f.path, f);
    }
  }

  for (const folder of conv.targetFolders ?? []) {
    const d = app.vault.getAbstractFileByPath(normalizePath(folder));
    if (d instanceof TFolder) {
      Vault.recurseChildren(d, (c) => {
        if (c instanceof TFile && c.extension === "md" && !excluded(c.path)) {
          set.set(c.path, c);
        }
      });
    }
  }

  return [...set.values()];
}
