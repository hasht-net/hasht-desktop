import type { KeyObject } from "node:crypto";
import { AppImageUpdater } from "electron-updater";
import type { DownloadExecutorTask } from "electron-updater/out/AppUpdater";
import { authenticateUpdate } from "./updatePublisher";

export class VerifiedAppImageUpdater extends AppImageUpdater {
  constructor(private readonly publisher: KeyObject) {
    super();
  }

  protected override async executeDownload(task: DownloadExecutorTask) {
    await authenticateUpdate(this.publisher, this.currentVersion, "appimage", task);
    // electron-updater checks the authenticated SHA-512 for fresh, differential and cached downloads.
    return super.executeDownload(task);
  }
}
