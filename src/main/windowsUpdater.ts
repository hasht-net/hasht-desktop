import type { KeyObject } from "node:crypto";
import { join } from "node:path";
import { NsisUpdater } from "electron-updater";
import type { UpdateDownloadedEvent } from "electron-updater";
import type { DownloadExecutorTask } from "electron-updater/out/AppUpdater";
import { authenticateUpdate } from "./updatePublisher";
import { updateDigest } from "./updateSigning";
import { readWindowsPublishers, verifyWindowsInstaller } from "./windowsUpdateSigning";

export class VerifiedNsisUpdater extends NsisUpdater {
  private verifiedInstaller: string | null = null;

  constructor(private readonly publisher: KeyObject) {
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

  protected override async executeDownload(task: DownloadExecutorTask) {
    this.verifiedInstaller = null;
    const digest = await authenticateUpdate(this.publisher, this.currentVersion, "nsis", task);
    const publishers = readWindowsPublishers(join(process.resourcesPath, "app-update.yml"));
    try {
      const result = await super.executeDownload(task);
      if (await updateDigest(result.updateFile) !== digest) throw new Error("Windows installer does not match the signed update digest");
      await verifyWindowsInstaller(publishers, result.updateFile);
      this.verifiedInstaller = result.updateFile;
      super.dispatchUpdateDownloaded({
        ...task.downloadUpdateOptions.updateInfoAndProvider.info,
        downloadedFile: result.updateFile,
      });
      return result;
    } catch (error) {
      await this.downloadedUpdateHelper?.clear();
      throw error;
    }
  }
}
