# macOS signing and TestFlight

Two distinct builds are required: regular Electron signed with Developer ID
and notarized for direct downloads; sandboxed MAS Electron signed for App Store
Connect and distributed through TestFlight / the App Store.

## Apple setup

1. Decide whether macOS and iOS share an App Store Connect record. The current
   bundle ID is `net.hasht.app`. Keep it for a shared record; if using separate
   records, settle both IDs before creating profiles or changing the app ID.
2. In developer.apple.com/account, register an explicit App ID matching the
   build. In App Store Connect, Apps > + > New App: macOS, Hasht, primary
   language English (US), matching Bundle ID, SKU `hasht-desktop-macos`.
   A shared record can add the iOS platform later.
3. Create Developer ID Application, Apple Distribution, and Mac Installer
   Distribution certificates. Export each certificate **with its private key**
   from Keychain Access as a password-protected .p12. Do not commit them.
4. Create a Mac App Store distribution provisioning profile for that explicit
   App ID and Apple Distribution certificate; download the .provisionprofile.
5. Use the App Store Connect team API key described below for notarization.
   App Store Connect access alone does not guarantee permission to create
   certificates: ask the Account Holder/Admin for developer-resource access.

## GitHub configuration

In hasht-net/hasht-desktop Settings > Environments, create the `release`
environment and configure required independent reviewers. Allow release tags
(`v*`) and the `main` branch for manual workflow runs; restrict who can create,
move, or delete release tags with a repository ruleset. Put the signing secrets
below in this environment and remove their repository-level copies:

| Name | Value |
| --- | --- |
| MAC_DEVELOPER_ID_P12 | Base64 Developer ID Application .p12 |
| MAC_DEVELOPER_ID_PASSWORD | Its export password |
| MAC_APP_STORE_P12 | Base64 Apple Distribution .p12 |
| MAC_APP_STORE_PASSWORD | Its export password |
| MAC_INSTALLER_P12 | Base64 Mac Installer Distribution .p12 |
| MAC_INSTALLER_PASSWORD | Its export password |
| MAC_APP_STORE_PROFILE | Base64 .provisionprofile |

On macOS, `base64 -i /path/to/file | pbcopy` copies the encoded file for pasting
into GitHub Secrets. Keep passwords and encoded private keys out of chat/logs.
Direct builds use the same `ASC_API_KEY_P8`, `ASC_KEY_ID` and `ASC_ISSUER_ID`
configuration as TestFlight uploads (below); no app-specific password is needed.

## Build and upload

Run Actions > Signed macOS > Run workflow with channel `testflight` or `direct`, and
an existing release tag such as `v0.1.15-beta.4`. The checkout and version both come
from that tag, which must point to a commit reachable from `main`. Run manual
workflows from `main`. Direct builds preserve the full version, including prerelease suffix,
in package metadata and filenames. Both channels explicitly set numeric
`CFBundleShortVersionString` and `CFBundleVersion` values; TestFlight package
metadata also uses the numeric core. The workflow run number and attempt form
`CFBundleVersion` for repeat uploads. Manual Signed macOS runs retain artifacts. The
normal Release workflow builds private artifacts and verifies the notarized apps
inside both architectures' DMGs and ZIPs, plus the updater manifest, before a
separate protected job attaches any assets to the GitHub release. It uploads the
updater manifests last. A failure during verification leaves the already-published
release entry in place but adds no assets. Missing signing credentials fail the job.

For TestFlight, download the artifact and upload the signed universal .pkg
using Apple's Transporter app. After processing in App Store Connect, complete
export compliance questions, create an internal TestFlight group, and add the
build and testers. External testers require beta review; supply beta contact
information and working review sign-in instructions.

Before expanding testing, verify sandboxed file upload/download, microphone,
camera, screen sharing, notifications and browser-handoff sign-in. MAS builds
use App Store/TestFlight updates rather than the GitHub DMG updater. A build
that signs successfully still needs Apple processing and runtime testing.

## Automatic prerelease uploads

Publishing a GitHub **prerelease** triggers Signed macOS to build, validate and
upload the universal MAS package to App Store Connect. This workflow must be included
in the released commit. Tags such as `v0.1.2-beta.1` use numeric Apple version
`0.1.2`; the workflow run number and attempt form the build number. Stable releases
do not trigger this TestFlight job. Manual dispatch supports an `upload` checkbox,
defaulting to false. The workflow has no push trigger; manual runs keep build
artifacts.

In App Store Connect > Users and Access > Integrations > App Store Connect API,
create a **Team Key** with Developer access. Download the .p8 once and save its
raw text (not base64) as `ASC_API_KEY_P8` in the `release` environment; remove
the repository-level copy. Add repository variables:

- `ASC_KEY_ID`: the key ID.
- `ASC_ISSUER_ID`: the team key’s issuer UUID.
- `ASC_MACOS_APP_ID`: the numeric Apple ID under Hasht > App Information.

The workflow uses `xcrun altool --validate-app` and `--upload-package`; API key
material is written only into a private temporary directory and removed on exit.
A successful upload does not mean Apple processing or beta review has completed.
Configure an internal TestFlight group with automatic distribution of new builds
in App Store Connect. External testers still require beta review.

## Desktop auto-updates

Direct-download macOS builds use electron-updater and Squirrel.Mac. Updates
are downloaded in the background, then the app offers Restart now / Later.
Restart now replaces the installed app without opening a DMG; Later leaves the
update staged for the next quit. TestFlight/App Store builds remain store-managed.

Keep both DMG and ZIP targets and the generated `*-mac.yml` update manifests
on the public GitHub release. Stable installations reject prereleases; beta
installations can receive compatible beta releases. Every future macOS update
must be signed with the same Apple developer identity/team.

Existing unsigned builds still contain the old DMG installer flow. Install the
first signed release manually once; subsequent signed releases use automatic
updates. A signed-to-signed install/restart test requires two published releases
and remains a release validation step.
