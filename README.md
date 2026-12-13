<p align="center">
  <img src="assets/logo.png" width="144" height="144" alt="bfwht.chr-Logo: eine Flasche mit rosa Inhalt und einem Stern">
</p>

<h1 align="center">bfwht.chr</h1>

<p align="center">
  <em>bottles filled with happy thoughts</em><br>
  Ein inoffizieller T3-Code-Fork mit getrenntem Profil, Workspace-Downloads und einer Anhangsgalerie.
</p>

<p align="center">
  <a href="#installation">Installation</a> ·
  <a href="#funktionen">Funktionen</a> ·
  <a href="#profil-importieren">Profil importieren</a> ·
  <a href="#lizenz">Lizenz</a> ·
  <a href="https://github.com/simon-krey/bfwht.chr/stargazers">GitHub-Sterne</a>
</p>

<p align="center">
  <a href="https://github.com/simon-krey/bfwht.chr/actions/workflows/fork.yml"><img src="https://github.com/simon-krey/bfwht.chr/actions/workflows/fork.yml/badge.svg?branch=main" alt="Fork checks"></a>
  <a href="https://github.com/simon-krey/bfwht.chr/stargazers"><img src="https://img.shields.io/github/stars/simon-krey/bfwht.chr?style=flat&amp;color=7a315c" alt="GitHub-Sterne"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/Lizenz-MIT-7a315c" alt="MIT-Lizenz"></a>
  <a href="#installation"><img src="https://img.shields.io/badge/Gepr%C3%BCft-Linux%20x86__64-7a315c" alt="Getestet auf Linux x86_64"></a>
</p>

## Installation

Die Vorschau **0.1.0** wurde auf **Linux x86_64** geprüft. Die Dateien stehen unter [GitHub Releases](https://github.com/simon-krey/bfwht.chr/releases/tag/bfwht-v0.1.0). Lade die gewünschte Datei und `SHA256SUMS` in denselben Ordner.

```bash
sha256sum --ignore-missing --check SHA256SUMS
```

| Paket | Start |
| --- | --- |
| AppImage | `chmod +x bfwht.chr-0.1.0-x86_64.AppImage`, dann `./bfwht.chr-0.1.0-x86_64.AppImage` |
| Debian-Paket | `sudo apt install ./bfwht.chr-0.1.0-amd64.deb`, dann **bfwht.chr** im App-Menü öffnen |
| CLI-Tarball | Mit Node.js **26.14.0** die folgenden Befehle ausführen |

```bash
npm install --global --offline --ignore-scripts ./bfwht-cli-0.1.0.tgz
bfwht --version
BFWHT_PORT=4783 bfwht serve --host 127.0.0.1 --no-browser
```

In einem zweiten Terminal erzeugt `bfwht pair` den Link für den Browser. Die [Release-Hinweise](fork/package/RELEASE.md) beschreiben Paketierung und Smoke-Tests.

## Funktionen

| Funktion | So findest du sie |
| --- | --- |
| **Originaldateien herunterladen** | Im Dateibaum des Workspace oder Worktrees. Die berechtigte Browser-Sitzung erhält die unveränderten Dateibytes. |
| **Anhänge wiederfinden** | In den Thread-Details oder Projekteinstellungen unter **Gallery**. Die Ansicht zeigt fehlende Dateien an und lädt weitere Seiten auf Wunsch. |
| **Tokens pro Sekunde** | In der Zusammenfassung abgeschlossener Turns. Bei fehlender belastbarer Modellzeit steht dort `— TPS`. |
| **Eigenes Profil** | Desktop und CLI verwenden standardmäßig `~/.bfwht.chr`. Mit `BFWHT_HOME` und `BFWHT_PORT` lassen sich Profil und Port ausdrücklich wählen. |

Goals und schreibende Dateioperationen sind als Prototypen im Quellcode enthalten. Ihre Freigabekriterien stehen im [Projektplan](PLAN.md).

## Profil importieren

Beende T3 Code und bfwht.chr. Der einmalige Linux-Import benötigt Node.js mit SQLite-Backup-API, `/usr/bin/python3` und ein **noch nicht vorhandenes Zielverzeichnis**. Nutze beim Parallelbetrieb getrennte Profile und Ports.

```bash
bfwht import --source "$HOME/.t3" --target "$HOME/.bfwht.chr" --json
```

Der Import übernimmt die Datenbank inklusive WAL und prüft die Kopie auf Integrität. Zugangsdaten und Gerätepaarungen bleiben im ursprünglichen Profil. Der Importbeleg liegt unter `userdata/bfwht-import.json` im Ziel.

## Aus dem Quellcode bauen

Voraussetzungen sind Git, `tar`, Node.js **26.14.0** und pnpm **12.26.0**. Die Befehle laufen im geklonten Repository.

```bash
git fetch --no-tags https://github.com/pingdotgg/t3code.git refs/tags/v0.1.16:refs/tags/v0.1.16
candidate="$(mktemp -d)/candidate"
node fork/sync.mjs prepare "$candidate"
node fork/sync.mjs verify "$candidate"
(cd "$candidate" && pnpm install --frozen-lockfile && APP_VERSION=0.1.0 pnpm exec vp run --filter @t3tools/desktop build:bundle)
node fork/smoke-cli.mjs "$candidate"
BFWHT_PORT=4783 node "$candidate/bfwht" serve --host 127.0.0.1 --no-browser
```

Dieses Repo enthält den Fork-Code und die Overlay-Registry. `prepare` erstellt daraus einen Kandidaten auf Basis von T3 Code **v0.1.16**. `verify` kontrolliert den Overlay gegen den Upstream-Pin.

## Lizenz

[MIT](LICENSE). Der [Copyright- und Herkunftshinweis](NOTICE.md) nennt [T3 Code](https://github.com/pingdotgg/t3code) als Upstream.

Der Name bedeutet *bottles filled with happy thoughts*. `.chr` spielt auf Charakterdateien an.
