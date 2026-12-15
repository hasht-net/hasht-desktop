import { join } from "node:path";
import { NsisUpdater } from "electron-updater";
import type { UpdateDownloadedEvent } from "electron-updater";
import type { DownloadUpdateOptions } from "electron-updater/out/AppUpdater";
import { readWindowsPublishers, verifyWindowsInstaller } from "./windowsUpdateSigning";

export class VerifiedNsisUpdater extends NsisUpdater {
  private verifiedInstaller: string | null = null;

  constructor() {
    super();
    this.disableWebInstaller = true;
    this.verifyUpdateCodeSignature = async (publishers, file) => {
      await verifyWindowsInstaller(publishers, file);
      return null;
    };
  }

  protected override get installerPath() {
    const path = super.installerPath;
    return path === this.verifiedInstaller ? path : null;
  }

  protected override dispatchUpdateDownloaded(_event: UpdateDownloadedEvent): void {
    // The base updater also dispatches for cached installers, which skip its NSIS verifier.
  }

  protected override async doDownloadUpdate(options: DownloadUpdateOptions) {
    this.verifiedInstaller = null;
    const publishers = readWindowsPublishers(join(process.resourcesPath, "app-update.yml"));
    try {
      const result = await super.doDownloadUpdate(options);
      await verifyWindowsInstaller(publishers, result.updateFile);
      this.verifiedInstaller = result.updateFile;
      super.dispatchUpdateDownloaded({ ...options.updateInfoAndProvider.info, downloadedFile: result.updateFile });
      return result;
    } catch (error) {
      await this.downloadedUpdateHelper?.clear();
      throw error;
    }
  }
}
