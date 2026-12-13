# bfwht.chr · Lokales CLI-Paket (M0)

Dieses Verzeichnis enthält nur Werkzeuge für einen **lokalen, offline** Staging-Schritt. Es wird nichts veröffentlicht, kein Registry-Eintrag geändert, kein echtes Profil geöffnet und der Kandidat nicht verändert.

## Voraussetzungen

- Gebauter Kandidat mit `apps/server/dist/bin.mjs` und `apps/server/dist/client/index.html`.
- Node `26.14.0` für den Smoke-Test; der Server braucht `node:sqlite`.
- `tar` und `npm`. Der Kandidaten-Build selbst braucht `git`, `pnpm` und die Upstream-Voraussetzungen.

## Paket bauen

```bash
candidate="$HOME/.cache/bfwht-candidate-2"
out="$(mktemp -d)"
node fork/package/pack-release.mjs --candidate "$candidate" --output-dir "$out"
```

Das Skript schreibt:

- `$out/@bfwht/cli/` – entpacktes Paket,
- `$out/bfwht-cli-<version>.tgz` – npm-kompatibles Tarball,
- `$out/SHA256SUMS` – Prüfsumme des Tarballs.

Es bricht ab, wenn der Kandidat unvollständig ist, ein Laufzeit-External fehlt, ein Symlink aus dem Kandidaten herauszeigt oder das Ausgabeverzeichnis im Kandidaten liegt.

## Tarball offline installieren und prüfen

```bash
mkdir "$out/install"
cd "$out/install"
npm init -y
npm install --offline --ignore-scripts --no-audit --no-fund "$out/bfwht-cli-0.1.0.tgz"

node node_modules/@bfwht/cli/bfwht --version
# bfwht v0.1.0
```

Der frische Smoke-Test läuft aus dem Fork-Checkout. Er vergleicht die Version mit dem Checkout und liest die aktivierten Add-ons aus dem installierten Kandidaten:

```bash
cd /pfad/zum/fork
node fork/smoke-cli.mjs "$out/install/node_modules/@bfwht/cli"
```

Der Smoke-Test nutzt ein temporäres `HOME` und getrennte `BFWHT_HOME`-Profile. Er prüft die Ablehnung des Upstream-Profils, Import und Wiederanlauf unter Linux sowie authentifizierte Downloads und die Galerie. In einem Core-only-Kandidaten prüft er stattdessen, dass beide optionalen HTTP-Routen fehlen. Er öffnet kein echtes Profil.

Mit `BFWHT_SMOKE_CHROMIUM=/pfad/zur/chromium-datei` prüft Chromium auf einer Same-Origin-Testseite, dass beide HTML-Antworten als bytegenaue Downloads gespeichert werden und keine Navigation auslösen. `BFWHT_SMOKE_GALLERY_UI=1` prüft zusätzlich die Galerie in den Projekteinstellungen und Thread-Details, fehlende Anhänge, Seitenwechsel und Download aus der Oberfläche. Auf einem minimalen Linux-Host braucht Chromium eine Fontconfig-Konfiguration und mindestens eine verfügbare Systemschrift.

## Paketinhalt

- `bfwht` – vorhandener Launcher aus dem Kandidaten.
- `fork/` – Offline-Importer, Profilprüfung und Manifest des gebauten Kandidaten mit Upstream-Pin und Add-on-Flags.
- `apps/server/dist` – Upstream-Bundle inklusive `dist/client`; Source-Maps werden entfernt.
- `node_modules` – installierte Laufzeit-Externals, die das Bundle von der Platte lädt:
  `@breezystack/lamejs`, `@cursor/sdk`, `@ff-labs/fff-node`, `ffi-rs`, `koffi`,
  `node-pty`, `onnxruntime-node`, `playwright-core`, `speech-rule-engine`,
  `transcribe-cpp`, `undici`, `zod` (inklusive installierter transitiver Abhängigkeiten).
- `NOTICE.md`, `LICENSE`, `package.json`.

`package.json` trägt `"private": true`, `bin: { "bfwht": "./bfwht" }`, die Upstream-Node-Engine und **keine** `dependencies`. Dadurch installiert npm das Tarball ohne Registry-Zugriff. `@t3tools/*`-Pakete werden weder kopiert noch umbenannt; ihre Importe bleiben im Upstream-Bundle unverändert.

`npm pack` kann `node_modules` nicht mitnehmen. Deshalb wird das Tarball wie im Upstream-Skript `scripts/build-npm-launcher.ts` mit `tar` geschrieben. Der Inhalt ist trotzdem ein normales npm-Paket (`package/`-Wurzel, `bin`, `package.json`).

Die Laufzeit-Externals werden aus dem bereits installierten Kandidaten gelesen. Das ist absichtlich offline und braucht weder pnpm noch Registry-Metadaten. Native Prebuilds werden auf den Paketierungs-Host reduziert:

- `onnxruntime-node/bin/napi-v*/<os>/<arch>`: nur Host-OS und Host-Architektur,
- `node-pty/prebuilds/<os>-<arch>`: nur Host-Schlüssel.

Ein Tarball ist damit host-spezifisch. Cross-Platform-Pakete sind ein separater Freigabeschritt.

## Tests

```bash
node --test fork/package/pack-release.test.mjs
```

Die Tests decken Manifest, Tarball-Inhalt, entfernte Source-Maps, Offline-Installation, Launcher-Aufruf, fehlende Bundle-Dateien, fehlende Laufzeit-Externals, Symlink-Ausbrüche, Host-Pruning und unveränderte `@t3tools`-Importe ab.

## Desktop-Paket unter Linux

Der Linux-x64-Build benötigt Rust mit dem Target `x86_64-unknown-linux-gnu`, `libsecret-1-dev`, `pkg-config`, ImageMagick und die Electron-Laufzeitbibliotheken. Aus dem gebauten Kandidaten lassen sich ein AppImage und das begleitende Debian-Paket erzeugen:

```bash
T3CODE_DESKTOP_VERSION=0.1.0 node scripts/build-desktop-artifact.ts \
  --platform linux --target AppImage --arch x64 --skip-build --output-dir /tmp/bfwht-desktop-out
```

Der lokale Build nutzt die gepinnte Electron-Version. Auf einem neuen Host braucht `electron-builder` einen Download oder einen gefüllten Cache.

Der Desktop-Fork lässt die `t3code://`-Zuordnung beim Original. Die OAuth-Rückleitung über die Clerk-Desktop-Bridge ist im Fork deaktiviert. Der Electron-interne Renderer und die lokale Serververbindung nutzen weiterhin ihre bestehenden Schnittstellen.

Signatur-/Notarisierungs-Gates:

- Desktop allgemein: `T3CODE_DESKTOP_SIGNED=true`; ohne dieses Flag deaktiviert das Skript die Signatur-Erkennung.
- Desktop macOS: electron-builder braucht `CSC_LINK`/`CSC_KEY_PASSWORD` oder eine Keychain-Identität; für die Notarisierung zusätzlich `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`. Der Passkey-Pfad verlangt außerdem `T3CODE_APPLE_TEAM_ID` und `T3CODE_MACOS_PROVISIONING_PROFILE`.
- Desktop Windows: `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`.
- CLI-Archiv macOS (separater Schritt): `T3CODE_CLI_MAC_SIGN_IDENTITY` und dieselben `APPLE_API_KEY*`-Werte.
- Linux: kein Plattform-Signaturdienst; Prüfsummen und ein sauberer Smoke-Test sind Pflicht.

## Freigabe vor einer Veröffentlichung

1. Vollständiger Kandidat: `pnpm install --frozen-lockfile`, `pnpm run check`, `pnpm run test`, `pnpm run build`.
2. CLI-Tarball auf einem sauberen temporären Profil installieren und `fork/smoke-cli.mjs` ausführen.
3. Desktop-Artefakt je Ziel-OS mit den oben genannten Voraussetzungen bauen, signieren/notarisieren und Prüfsummen veröffentlichen.
4. `private: true` erst mit einer ausdrücklichen Release-Entscheidung entfernen; bis dahin blockiert npm einen versehentlichen Publish.
5. `~/.t3` und echte Profile niemals als `BFWHT_HOME` verwenden. Der Smoke-Test nutzt ausschließlich temporäre Profile und lehnt Upstream-Aliase ab.
