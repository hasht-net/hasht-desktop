# Windows and Linux desktop update signing

The Release workflow can publish without Windows Authenticode or detached
NSIS/AppImage signatures until each signing setup is configured. Incomplete
configuration fails the release. Configure these signing secrets in the protected
`release` environment, not as repository-wide secrets. macOS signing is unchanged.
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
SignTool signing backend before configuring Authenticode.
If all three secrets are unset, the workflow warns and publishes unsigned
installers. With all three configured, the build requires signing, checks the
publisher in each packaged
`resources/app-update.yml`, and checks every NSIS installer with Authenticode.
Installed apps use the locally packaged publisher name, not a publisher supplied
by the feed. Renew under the same subject for seamless updates.

## Signed Windows and Linux updates

Generate a dedicated Ed25519 keypair on a trusted machine outside the repository:

```sh
umask 077
openssl genpkey -algorithm ED25519 -out desktop-update-private.pem
openssl pkey -in desktop-update-private.pem -pubout -out desktop-update-public.pem
```

- Put the raw contents of `desktop-update-private.pem` in the existing
  `APPIMAGE_SIGNING_PRIVATE_KEY` environment secret, now shared by NSIS and
  AppImage. If it is already configured, keep using that key. Never commit the
  private key.
- `build/update-signing-public.pem` holds the publisher's public key. To rotate
  it, replace it with `desktop-update-public.pem` in a reviewed commit before
  cutting a release tag. With a real key checked in, a release without
  `APPIMAGE_SIGNING_PRIVATE_KEY`, or with a mismatched one, fails. (A build
  carrying the old placeholder text disables NSIS and AppImage auto-updates and
  must be updated manually.) NSIS auto-updates also require an Authenticode
  publisher.

The signing step checks the keypair, metadata, and SHA-512 on disk and writes
one `.sig` next to every updater installer (`.exe.sig` or `.AppImage.sig`).
The updater checks the signature against the packaged key and the advertised
version, architecture, filename, and SHA-512. The signed version must be
strictly newer than the installed version by SemVer precedence, including
prereleases. The digest must match the actual installer, even for cached
downloads. NSIS still requires a valid Authenticode publisher match. Keep the
detached signatures next to their installers on the public release. Linux deb,
rpm, and AUR updates remain owned by their package managers.

## Rollout and validation

Users of earlier Windows and AppImage builds must install the first trusted
release manually from a trusted download. Old builds do not enforce the new
publisher anchors. Plan a trusted manual install for any change of Windows
publisher subject or Ed25519 key unless a compatible trust transition ships
first.

Before promoting, run the Release workflow manually against the reviewed
source. On isolated Windows and Linux test systems, install the trusted x64
and arm64 builds and verify a newer version with the same publisher is offered,
stages, and installs. Verify that a differently signed NSIS installer, a missing
or wrong detached signature, an altered installer, and an equal, older, or
relabeled signed version do not stage or install.
Exercise stable and prerelease channels using the matching release assets.
