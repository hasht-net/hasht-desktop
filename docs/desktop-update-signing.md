# Windows and Linux desktop update signing

The Release workflow verifies Windows NSIS and signs Linux AppImage updates
before uploading anything to the public GitHub release. Configure these signing
secrets in the protected `release` environment, not as repository-wide secrets.
Keep environment approval and tag protection configured as described in
[macOS signing](macos-signing.md).

## Windows NSIS

- `WIN_CSC_LINK`: base64 PKCS#12/PFX containing an Authenticode signing
  certificate and its private key, usable by electron-builder SignTool.
- `WIN_CSC_KEY_PASSWORD`: the PFX password.
- `WIN_PUBLISHER_NAME`: the certificate's full Subject DN, exactly as Windows
  reports it. Obtain it from a known-good signed executable using
  `(Get-AuthenticodeSignature -LiteralPath .\signed.exe).SignerCertificate.Subject`.

Use a signing certificate trusted by supported Windows systems. If your
certificate policy does not allow an exportable PFX, configure a supported
SignTool signing backend before releasing; do not publish unsigned installers.
The build requires signing, checks the publisher in each packaged
`resources/app-update.yml`, and checks every NSIS installer with Authenticode.
Installed apps use the locally packaged publisher name, not a publisher supplied
by the feed. Renew under the same subject for seamless updates.

## Linux AppImage

Generate a dedicated Ed25519 keypair on a trusted machine outside the repository:

```sh
umask 077
openssl genpkey -algorithm ED25519 -out appimage-private.pem
openssl pkey -in appimage-private.pem -pubout -out appimage-public.pem
```

- Put the raw contents of `appimage-private.pem` in the environment secret
  `APPIMAGE_SIGNING_PRIVATE_KEY`. Never commit the private key.
- Replace `build/update-signing-public.pem` with `appimage-public.pem` in a
  reviewed commit before cutting a release tag. The checked-in placeholder
  disables AppImage auto-updates and prevents release signing.

The signing step checks the keypair, metadata, and SHA-512 on disk and writes
one `<asset>.AppImage.sig` per architecture. The updater checks that signature
against the packaged key and the version, architecture, filename, and SHA-512
of the selected update. electron-updater checks the signed digest against the
actual AppImage before staging it. Leave the detached signatures next to their
AppImages on the public release. Linux deb, rpm, and AUR updates remain owned
by their package managers.

## Rollout and validation

Users of earlier Windows and AppImage builds must install the first trusted
release manually from a trusted download. Old builds do not enforce the new
publisher anchors. Plan a trusted manual install for any change of Windows
publisher subject or AppImage key unless a compatible trust transition ships
first.

Before promoting, run the Release workflow manually against the reviewed
source. On isolated Windows and Linux test systems, install the trusted x64
and arm64 builds and verify a newer version with the same publisher is offered,
stages, and installs. Verify that a differently signed NSIS installer, a missing
or wrong AppImage signature, and an altered AppImage do not stage or install.
Exercise stable and prerelease channels using the matching release assets.
