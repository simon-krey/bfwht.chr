# bfwht.chr — Projektplan

## Ziel und Grenzen

T3 Code bleibt Laufzeit, Client und Datenmodell. Der Layer ergänzt Datei-Download, Turn-TPS, Thread-/Projekt-Galerie, überprüfbare Goals und Datei-Management. Ohne Add-ons muss T3 funktional bleiben. Keine Group Chats, Multi-Agent-Rooms, eigener Client oder Relay, zusätzliche Telemetrie, mobile Neuentwicklung oder visuelles Redesign. Bestehende Telemetrie und ihre Abschaltung nicht verändern.

**Identität:** Repository und Produkt `bfwht.chr`, Electron `dev.bfwht.chr`, CLI `bfwht`, öffentliche Pakete `@bfwht/*`, Konfiguration `BFWHT_*`. Interne `@t3tools/*` nicht umbenennen. Eigenes PNG mit Dateinamen `bfwht.chr` ausliefern; für Betriebssystem-Pakete daraus die nötigen Icon-Formate erzeugen. Kein T3-Logo. `NOTICE.md` übernimmt den Copyright-Vermerk aus der gepinnten Upstream-Lizenz und den Satz „bfwht.chr ist ein inoffizieller Fork von T3 Code.“ Lizenz mitliefern.

`bfwht` steht für „bottles filled with happy thoughts“, die Sayori-Referenz aus *Doki Doki Literature Club* („a sad poem can help give the raincloud a little hug“). `.chr` verweist auf die Charakterdateien: Etwas trägt eine andere Endung, ohne im Kern etwas Neues zu sein. Das Bottle-Motiv hat eine technische Konsequenz: Das Ziel bleibt in der Datenbank, nicht im Gespräch. Ein Ziel ohne erreichbare Definition of Done braucht einen ausdrücklich sichtbaren Zustand `blocked`.

## Verifikationsrunde · 12. Dezember 2026

Höchster stabiler Upstream-Tag: `v0.1.16`, Commit `64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff`. Alle Zeilen unten beziehen sich auf diesen Commit in `pingdotgg/t3code`, nicht auf dieses Gerüst. `main` geprüft bei `dbe4c98ee7bedb7cf13edc7ecdf05677957b6305`: Filesystem-Contract und Workspace-Dateidienst gegenüber Tag unverändert, Codex-Adapter geändert. Release-Tag als Basis nehmen, nicht einen beweglichen Branch.

| Stichprobe | Konsequenz für die Umsetzung |
|---|---|
| `apps/web/src/components/files/FileBrowserPanel.tsx:252` übergibt `cwd` als Workspace-Root. `packages/contracts/src/assets.ts:35` und `:42` unterscheiden Thread-Medien und Draft-Workspace; beide erlauben Attachment-Disposition. `apps/server/src/assets/MediaFile.ts:51` öffnet Dateien mit Identitätsprüfung, `:130` streamt sie. | Aktion an die ausgewählte Workspace-Datei binden, nicht an den Preview-Renderer. Contract allein beweist weder beliebige MIME-Typen noch Autorisierung: beides in M1 testen. |
| `packages/contracts/src/filesystem.ts:9` und `:30` definieren Metadaten und Browse. **Nicht** gleichbedeutend mit „T3 kann nicht schreiben“: `apps/server/src/workspace/WorkspaceFileSystem.ts:144` und `:641` enthalten `writeFile`. | Kein zweiter Editor-Schreibpfad; Überschreiben ist aber kein exklusives Anlegen. |
| `apps/server/src/provider/ClaudeTurnTokenUsage.ts:150`, `apps/server/src/provider/CodexTurnTokenUsage.ts:137`: Normalisierung bzw. Abschluss der Turn-Zählung. `packages/shared/src/usageMerge.ts:329`: Usage-Aggregation; in dieser Datei weder `computeTurnModelDuration` noch `TURN_TOOL_ITEM_TYPES`. | Normalisierte Turn-Daten nutzen; keine Zeitmessung aus der Rendering-Dauer und kein Port des Aggregationspatches. |
| `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:9175` verarbeitet native Goal-Kommandos; `:9210` setzt ein natives Goal. `package.json:25`, `:30`, `:47`, `:77` belegen Build-, Check-, Test-Skripte und Package-Manager. | Kein zweiter nativer Goal-Loop. Eigenständiger Mehrwert: servergeprüfte Einzelkriterien, Evidenz, begrenzte Fortsetzung. |

**Öffentliche Vorarbeiten:** Files-PR `pingdotgg/t3code#50221` ist offen, nicht gemergt; die aktuelle PR-Metadatenabfrage ergibt **+2364/−149, 42 Dateien**, nicht die Zahlen der Vorlage. Ihr Umfang (u. a. Anlegen/Papierkorb) ist kein Nachweis für sicheres Verschieben. Nicht kopieren. Offene PRs `#35440` (Codex-Resume) und `#48232` (Claude-Goal-Text) sowie Discussions `#52441` (Wiederaufnahme des Owner-Chats), `#33059` (OpenCode-Goals) und `#38152` (destruktive Dateibefehle unter Windows) beeinflussen M4/M5. Diskussionen sind Anforderungen, keine gelieferten APIs. Vor jedem dieser Milestones erneut auf gemergte Teilfunktionen prüfen und redundante Arbeit streichen.

**Ungeprüft:** Stardust-Version, Dateigrößen, Patchumfang und Galerie-SQL aus der Vorlage; MIME-Abdeckung der heutigen Save-Buttons, konkreter Projektionsvertrag, vollständige Provider-Parität und Verfügbarkeit von Paket-/Kontonamen. Keine dieser Annahmen ist eine Release-Voraussetzung ohne erneute Prüfung. Folgende Modul-, Tabellen-, Capability- und Toolnamen sind **Entwürfe**, keine behaupteten Upstream-APIs.

## Architekturentscheidungen

| ADR | Kontext und Optionen | Entscheidung | Konsequenz / Abbruchbedingung |
|---|---|---|---|
| 01 · Fork-Form | Harter Fork vereinfacht lokale Änderungen, erschwert jeden Sync; externes Plugin hat keinen garantierten Zugriff auf den Turn-Lifecycle. | Additiver Fork. Pro Integrationsstelle nur markierter Import, Spread oder Mount, jeweils eine Zeile mit `Fork add-on(<id>)`. Feature-Logik, Tests, Packaging-Overlay und Defaults in neuen Dateien. | Registry ist Allowlist. Fehlt ein schmaler Einstieg, Feature auslassen oder Erweiterungspunkt upstream vorschlagen, nicht die Kernfunktion kopieren. Metadaten ohne Kommentarformat nicht editieren; Release-Manifest im Staging generieren. |
| 02 · Persistenz | Upstream-Migrationsnummern können kollidieren; zweite laufende DB erschwert konsistente Goal-Entscheide. | Eigene Tabellen in **der Fork-DB**, eigenes Schema-Modul nach erfolgreicher Upstream-Initialisierung. Nie Dateien in `apps/server/src/persistence/Migrations/` hinzufügen, nie Upstream-Tabellen ändern. | Unabhängige Versionsfolge; Galerie nur lesend. Bei inkompatiblem Add-on-Schema Add-on nicht starten; keine Reparatur auf Verdacht. |
| 03 · Goal-Gate | Ein Client kann offline sein; Prompttext und Provider-„fertig“ sind keine Beweise. | Gate im Server an Turn-Ende und vor jeder Fortsetzung. Native Goals weiter nutzbar, aber pro Thread/Turn genau ein Fortsetzungsbesitzer. Im verwalteten Modus kein paralleler nativer Autostart. | Provider ohne zuverlässig trennbares Ende, Interrupt und exklusiven Start zunächst nicht freischalten. UI zeigt den Unterschied zwischen beendetem Provider-Turn und offenem Goal. |
| 04 · TPS | Stardust-Patch an `usageMerge` übernehmen, schätzen oder lokal berechnen? | Nur Turn-TPS als reiner Add-on-Selektor. Keine globale Statistik, kein Merge-Patch. | Fehlende Messgrundlage ergibt „—“, nicht geschätzte Geschwindigkeit. Eigene optionale Timing-Daten nur, wenn M2 die Notwendigkeit belegt. |
| 05 · Wire und Rechte | Neuer Client kann mit altem Server sprechen und umgekehrt. | Additive, optionale Capability pro Feature; fehlend bedeutet aus. Alte Schemas nicht um Pflichtfelder erweitern. Rechte unabhängig von UI serverseitig prüfen. | Bei strikt dekodierenden Altclients keine neuen Felder ungefragt senden; Fähigkeiten separat aushandeln. Kein Fallback von „create“ auf „save“. |

### Profiltrennung und Import

Launcher, Desktop und Server lösen vor jeder DB-Öffnung denselben kanonischen Profilpfad auf: `BFWHT_HOME` oder `~/.bfwht.chr`. Electron-User-Data und Single-Instance-Lock ebenfalls trennen. Start verweigern, wenn der Pfad auf das Upstream-Profil, einen Unterordner davon oder dieselbe DB-Datei zeigt (auch Symlink/Hardlink). Kein implizites Lesen oder Migrieren von `~/.t3`. Wechsel: Original-Launcher für T3, `bfwht` bzw. eigene Desktop-App für den Fork; bei Parallelbetrieb getrennte Ports. Kein Zurückschreiben und kein automatisches Zusammenführen.

Optionaler einmaliger Import **nur in ein leeres Ziel**: Nutzer stoppt beide Instanzen; exklusiven Zugriff nachweisen oder abbrechen. SQLite per Backup-Schnittstelle in temporäres privates Ziel kopieren (WAL berücksichtigen), nur benötigte Attachments und portable Einstellungen regulär kopieren, keine Links, Locks, Zugangstoken oder Gerätepaarungen übernehmen. Verweise auf alten Profilpfad prüfen; nicht auflösbare Anhänge melden. `integrity_check`, Stichprobe Thread/Attachment, dann Ziel auf demselben Volume atomar einsetzen, Herkunft/Version als Importbeleg speichern. Bei Fehler Staging verwerfen; Quelle bleibt unangetastet. Rollback durch Start des Originals, nicht durch Öffnen der Fork-DB mit T3.

## Add-on-Registry

Eigene Dateien sind **geplant**. Kurznotation: `W` = `apps/web/src/components`, `S` = `apps/server/src`, `C` = `packages/contracts/src`. Die Registry hält je Release konkrete Hook-Datei, Marker, Capability und Owner. Noch nicht geprüfte Mounts sind Freigabepunkte, keine bereits verfügbaren Hooks.

| ID | Zweck | Eigene Dateien (geplant) | Betroffene Upstream-Dateien / Hook | Abhängigkeit |
|---|---|---|---|---|
| `core` | Profil, Branding, Manifest, Sync | `fork/manifest.json`, `fork/package/`, `fork/sync`, `S/bfwhtSchema/` | Launcher-, Desktop- und Server-Bootstrap: Mounts ungeprüft | keine |
| `download` | Originaldatei speichern | `W/bfwhtDownload/DownloadAction.tsx` | `W/files/FileBrowserPanel.tsx`: Aktionsliste; Asset-Contract und MediaFile nur nutzen | core, Workspace-Leserecht |
| `tps` | TPS am Chat-Turn | `W/bfwhtTps/TurnRate.tsx`, `W/bfwhtTps/turnRate.ts` | Chat-Turn-Status: Mount ungeprüft; Provider-Normalizer nur lesen | core, Output-Zähler und Timing |
| `gallery` | Artefakte pro Thread/Projekt | `S/bfwhtGallery/`, `C/bfwhtGallery.ts`, `W/bfwhtGallery/` | Server-RPC-Registry und Thread-/Projektansicht: je ein Mount ungeprüft | core, freigegebene Projektion und Asset-Leserecht |
| `goals` | DoD, Evidenz und Gate | `S/bfwhtGoals/`, `C/bfwhtGoals.ts`, `W/bfwhtGoals/` | Turn-Start/-Ende, Interrupt, Tool-/RPC-Registry, `W/chat/ThreadDetailsPanel.tsx`: Mounts ungeprüft | core, Schema, exklusiver Scheduler |
| `files` | Anlegen, Rename/Move, Trash | `S/bfwhtFiles/`, `C/bfwhtFiles.ts`, `W/bfwhtFiles/` | `W/files/FileExplorerPane.tsx`, Workspace-Dienst, RPC-Scopes: Aktionen/Registrierung ungeprüft | core, Schreibrecht, sichere Host-Primitiven |

## Arbeitsströme und Freigabe

Aufwand in Personentagen, inklusive Tests und Review, ohne Wartezeit auf Upstream. Sicherheits-Spikes früh ansetzen; die Schreibfunktion zuletzt ausliefern.

| MS | Ziel | Aufgaben (Checkliste) | Done when | PT |
|---|---|---|---|---:|
| M0 | Wartbare Basis | ☐ Tag und Fork-Historie verbinden, bestehendes Gerüst bewahren ☐ Manifest/Marker-CI und Packaging ☐ Import/Restore ☐ Goal- und Dateisicherheits-Hooks auf Machbarkeit prüfen | Zwei Apps öffnen parallel verschiedene DBs; Import mit WAL liefert denselben Beispiel-Thread; Alias auf `~/.t3` scheitert; Probe-Sync und Rollback auf Wegwerfprofil gelingen. | 4–6 |
| M1 | Download als kleiner vertikaler Release | ☐ Aktion unabhängig von Vorschau ☐ vorhandene Asset-URL für Thread/Draft verwenden ☐ Dateiname/Fehlerzustände | Markdown, Code, CSV, HTML, unbekannter Binärtyp, leere und große Datei heruntergeladen; Hash entspricht Original, HTML wird nicht inline ausgeführt; fremder Workspace verweigert. Erster kompletter Sync-/Release-Durchlauf grün. | 1–2 |
| M2 | Ehrliche TPS | ☐ Provider-Fixtures ☐ Zeitbasis validieren ☐ Anzeige am abgeschlossenen Turn | 120 Output-Tokens / 2 s Modellzeit = 60 TPS; Tool-Wartezeit ändert das Ergebnis nicht. Fehlende oder widersprüchliche Daten zeigen „—“. Kein Diff in `usageMerge.ts`. | 2–4 |
| M3 | Galerie ohne zweite Wahrheit | ☐ Projektionsfixture prüfen ☐ paginierte Lesesichten ☐ Asset-Auflösung und leere/fehlende Medien | Zwei Threads im selben Projekt korrekt vereinigt, fremdes Projekt ausgeschlossen; Cursor ohne Duplikate, fehlende Datei als Platzhalter; Read-only-DB-Test ohne Migration grün. | 3–5 |
| M4 | Begrenzte verifizierte Goals | ☐ Persistenz und Tools ☐ Gate und native Exklusivität ☐ Details-Karte ☐ Crash-/Budget-/Interrupt-Tests | Gleicher Stand nach Compaction und Serverneustart; falsche Evidenz schließt nicht ab; kein vierter Nudge, keine Doppelstarts, Pause während Start-Rennen wirksam. | 8–13 |
| M5 | Sichere Dateioperationen | ☐ Rechte und Limits ☐ Host-Primitiven ☐ Konflikt-/Trash-UX ☐ Plattformtests | Gesamte negative Sicherheitsmatrix grün, fremde Sentinel-Dateien unverändert; abgelehnte Operation lässt Quelle und Ziel intakt. Unsichere Host-/Remote-Kombination bietet nur Lesen. | 8–14 |

M1 beweist den Fork-Prozess ohne Schreibrecht. M2 isoliert Messqualität, M3 testet projektbezogene Rechte noch ohne Mutationen. M4 führt persistierte Entscheidungen und Abbruchtests ein. M5 kommt zuletzt: Ein fehlerhaftes Label ist korrigierbar, eine überschriebene Nutzerdatei nicht.

## Lese-Features: Datenverträge und Fehlerfälle

- **Download:** nur reguläre Dateien im autorisierten Workspace, keine Host-Ordner, Verzeichnisse oder Geräte. Bestehenden authentifizierten Asset-Fluss und dessen Ablaufzeit nutzen; keine beliebige absolute Pfadangabe. Byte-Stream statt Preview-Text oder komplettem Browser-Blob. Dateiname ohne Steuerzeichen, Abbruch schließt Handle. Falls die bestehende Route Formate filtert, eng begrenzter optionaler Attachment-Handler mit denselben Zugriffsprüfungen statt globaler Lockerung.
- **TPS:** Output-Tokens eines finalisierten Turns geteilt durch Sekunden aktiver Modellgenerierung. Vorrang für verlässliche Provider-Modellzeit; sonst nur eindeutig gepaarte Generierungsintervalle vereinigen. Queue, Tools, Freigaben und Lücken nicht mitzählen. Keine Cache-/Input-Tokens, Thinking nicht zusätzlich zu einem bereits inklusiven Output zählen. Kumulative Ereignisse nicht summieren. Null Output bei positiver Dauer = 0; keine/negative Dauer, unvollständiges Timing oder unbekannte Zählweise = „—“. Tooltip nennt Zähler, Zeitbasis und Einheit.
- **Galerie:** kein Dateisystem-Crawl. Adapter liest autorisierte Thread-Projektionen; Kandidat laut Vorlage `orchestration_v2_projection_threads` (**ungeprüft**, M3 bestätigt Struktur per Fixture). Nur strukturierte Artefakt-/Attachment-Verweise, kein Ausführen oder Auflösen beliebiger Chat-Links. Thread-ID oder serverseitig aufgelöste Projektzugehörigkeit filtern, **vor** Pagination und Zählung. Stabil sortieren nach Zeitpunkt und eindeutiger Referenz-ID; gleiche Referenz innerhalb eines Threads deduplizieren, Herkunft erhalten. Vorschau lazy, nicht vertrauenswürdiges HTML als Download. Kein Indexschema im MVP; bei untragbarer Laufzeit zuerst Query und Cursor messen, keine Upstream-Indizes anlegen.

## Goals: Zustand, Belege und Ausführung

**Schema v1.** Eigene Tabellen mit `CREATE TABLE IF NOT EXISTS` initialisieren. `bfwht_schema(component PK, version)` steuert transaktionale, geordnete Upgrades unter exklusiver Schreibsperre. Version erst nach erfolgreichem Schritt erhöhen; bei neuerer Version nicht schreiben. Vor jedem Upgrade Snapshot; keine Downgrade-DDL. Referenzen auf Upstream sind logische IDs, keine kaskadierenden Änderungen in dessen Tabellen.

| Tabelle | Felder und Invarianten |
|---|---|
| `bfwht_goal` | `id` PK, `threadId`, Workspace-/Worktree-Identität, Titel, Status, Revision, Zeitstempel inkl. `achievedAt`, Blockgrund, Budget und Verbrauch (Turns/Nudges/Tokens/Deadline). Partiell eindeutig pro Thread für `active` oder `blocked`; Index Status/Deadline. |
| `bfwht_goal_item` | PK, Goal-FK, Position, Text, Modus `command/artifact/human`, typisierte Prüfspezifikation, Spezifikationsrevision, Status. Eindeutig Goal/Position. Kein Goal ohne Item. |
| `bfwht_goal_evidence` | PK, Item-FK, Spezifikationsrevision, Prüferidentität, Art, begrenzter redigierter Payload, Turn-ID soweit vorhanden, Zeitpunkt, Worktree-/Dateirevision. Index Item/Revision/Zeit. Belege nur anhängen, nach Änderung nicht weiter gültig. |
| `bfwht_goal_dispatch` | PK, Goal-FK, auslösender Turn, Generation, Status, Budgetreservierung, Run-ID, Lease/Frist. Eindeutiger Schlüssel Goal/Turn/Generation gegen doppelte Abschlussereignisse. Auch Blockbenachrichtigung mit stabilem Ereignisschlüssel zustellen. |

**Lebenszyklus.** `goal_set` im Owner-Thread schlägt Titel und mindestens ein strukturiertes Item vor. Mensch darf bestätigen/ändern; bis zur Freigabe kein autonomer Start. Änderungen erhöhen Revision und entwerten betroffene Belege. `goal_read` liefert denselben DB-Stand an Karte und Agent. Vor jedem Owner-Turn einen frischen Envelope mit Revision, offenen Kriterien, gültigen Belegen und Restbudget rendern. Gesprächsverlauf ist nie die Quelle. Subagents erben nur Lesezugriff; auch andere Threads im selben Worktree können nicht abschließen. Beim Wechsel des Worktrees blockieren, bis der Mensch neu bindet und relevante Belege erneut prüft.

`goal_check` fordert eine Prüfung an, setzt aber keinen Erfolgsstatus. Für `command` führt der Server nur eine vom Menschen genehmigte, unveränderte Prüfspezifikation im gebundenen Workspace mit Zeit-/Ausgabelimit und bestehenden Sandbox-Rechten aus. Erwarteten Exit-Code und ggf. Testresultat prüfen, Auszug und Revision speichern. Für `artifact` prüft der Server reguläre Datei, erwartete Eigenschaften und ggf. vorab festgelegten Hash, nicht nur einen vom Agenten gelieferten Hash. Für `human` zählt nur eine authentifizierte Nutzerbestätigung für die konkrete Itemrevision. Kein Tool darf eigene Evidenz attestieren. Vor Abschluss veränderliche Artefakte neu prüfen; geänderte Testgrundlage entwertet den Testbeleg.

**Turn-Gate und Budget:** Ein Provider-Turn darf technisch enden. Der Server darf den Auftrag erst als erledigt anzeigen, wenn alle aktuellen Items nachgewiesen sind. Das Gate liest Status und Revision erneut und entscheidet transaktional: (1) gültige Evidenz für alle Items → `achieved`; (2) manuelle Hilfe, keine sichere Prüfung oder Limit → `blocked`, mit fehlendem Item, Grund und nächstem Nutzerschritt; (3) sonst exakt eine Fortsetzung für diesen Abschluss reservieren. Standard maximal **3 Nudges, 8 Turns insgesamt, 30 Minuten Wall-Clock** ab Freigabe. Optionales Tokenlimit nur auf Providern mit erzwingbarer Reservierung/Output-Grenze; sonst Konfiguration zurückweisen, nicht als hartes Limit bewerben. Deadline per Servertimer auch während eines Turns durchsetzen; Budget vor Dispatch reservieren. Kein Reconnect, Prüffehler oder Toolaufruf setzt Zähler zurück.

`goal_blocked` ist jederzeit zulässig; `blocked` beendet die automatische Arbeit, nicht die Nachvollziehbarkeit. Nutzer-Pause setzt `blocked(reason=user_pause)`; `goal_abandon` setzt terminal `abandoned`. In beiden Fällen Generation zuerst atomar sperren, Warteschlange verwerfen, laufenden Provider/Prüfprozess unterbrechen; verspätete Events können nicht reaktivieren. Wiederaufnahme nur explizit mit neu geprüftem Restbudget, bei ausgeschöpftem Budget nur nach ausdrücklicher Erhöhung. Erfolg löst **keinen Merge** aus.

**Neustart und T3-Zustände:** Vor Dispatch Lease und Generation erneut prüfen. Nach Crash bestehende Run-ID mit Provider abgleichen und wenn möglich wieder anbinden; unklarer Start → blockieren statt erneut senden. Keine Fortsetzung bei Settled, Snooze, fehlender Berechtigung oder Usage-Limit; vorhandene Reset-Zeit anzeigen, Reset allein startet keinen zweiten Loop. Zustandswechsel während laufender Arbeit respektieren. Abgelaufene Deadline zuerst auswerten. Native Goal-Aktivität nicht still übernehmen; bei Konflikt erklärt die Karte, welcher Modus pausiert werden muss.

**UI:** Karte in Thread-Details mit Titel/Status, Fortschritt je Item, lesbarem Prüfkriterium, Evidenz-Viewer (Quelle, Zeitpunkt, Revision, gekürzte Ausgabe), Restbudget/Deadline, Blockgrund und Aktionen Bestätigen, Ändern, Pause, Fortsetzen, Abandon. Fehlende Human-Freigabe direkt am Item anbieten. Ohne Capability bleibt die bestehende Oberfläche unverändert.

## Datei-Management und Teststrategie

Nur registrierte Workspaces. Der Server leitet Root und Schreibrecht aus authentifizierter Sitzung, Projekt und Worktree ab, nicht aus Client-`cwd`. Create (Datei/Ordner) exklusiv; Rename/Move nur innerhalb desselben Roots, nie überschreiben oder über Volumes kopieren. Delete im MVP ausschließlich wiederherstellbar; kein stiller permanenter Fallback. Ziel, Typ und bei Ordnern Umfang bestätigen; bei fremd geänderter Identität neu bestätigen. Dirty Editor oder ausstehendes Autosave vor Mutation koordinieren; bei Fehler abbrechen, danach Baum/Editorpfade aktualisieren.

Validierung beider Pfadseiten: absolute Pfade, `..`, Root, `.git`, Geräte-, UNC-/Drive-Sonderpfade und Symlink-/Reparse-Traversal ablehnen. **`realpath` vor `rename` reicht nicht:** Operation an geprüften Eltern-Handles verankern, atomare No-Replace-Primitive und vertrauenswürdige Trash-Semantik pro OS nachweisen. Auch Verschieben eines Elternverzeichnisses während der Operation berücksichtigen. Keine rekursive Löschung als Ersatz. Wo Containment, Objektidentität oder reversible Entfernung nicht garantiert sind, jeweilige Mutation nicht anbieten. Remote standardmäßig read-only; separate, eng auf Workspace und Operation gebundene Freigabe erst nach Review, bei Delete zusätzlich kurzlebige Bestätigung für die geprüfte Objektversion. Keine neuen Netzwerk-Listener.

| Ebene | Prüffälle und Oracle |
|---|---|
| Unit | TPS mit Tool-Wartezeit, überlappenden Spans, doppelten Zählerständen, Nullwerten; Galerie-Cursor und Zugriffsfilter; Goal-Zustandsmatrix inkl. ungültiger Übergänge, Revision und Budgetgrenzen mit Fake Clock; Pfad-/Namenspolitik je OS. |
| Integration · Goals | Echte SQLite, kontrollierter Provider: Compaction, Neustart vor/nach Dispatch, doppelte Endevents, paralleles Pause/Check, veralteter Hash, fehlgeschlagener Test, gefälschte Human-Bestätigung, Subagent-Schreibversuch, Usage-Reset und abgelaufene Deadline. Zähler, aktive Runs und Benachrichtigungen zählen; kein Abschluss ohne gültige Belege, kein Start nach Abbruch. |
| Integration · Dateien | Temporäre Workspaces mit externen Sentinel-Dateien; positive Create/Move/Trash/Restore-Fälle. Beide Pfadseiten, Symlink-Eltern, Junctions, konkurrierende Zielanlage und Elternwechsel über deterministische Barrieren zwischen Prüfung und Ausführung testen. Inhalt/Identität der Sentinels sowie Konfliktziel unverändert. Ohne Scope, mit fremder Projekt-ID, abgelaufener Bestätigung und wiederholter Anfrage verweigern. |
| Integration · Kompatibilität | Altclient ↔ Neuserver, Neuclient ↔ Altserver, alle Add-ons aus; bestehende Chats funktionieren. Profilimport mit WAL und simuliertem Abbruch; alte/neue Schemafixtures, wiederholter Start, Galerie nur lesend, keine neuen Upstream-Migrationsdateien. |
| Manuell vor Release | Web und Electron: Originalbytes inkl. HTML herunterladen, Draft/Worktree wechseln, große Galerie scrollen, Beleg prüfen, laufendes Goal pausieren, Dirty-Editor-Konflikt und Wiederherstellung aus Trash auf jedem freigeschalteten OS testen. |

## Risiken

| Risiko | Eintritt | Wirkung | Gegenmaßnahme |
|---|---|---|---|
| Upstream-Drift / doppelte Funktion | hoch | Konflikte, konkurrierende Scheduler | Tag pinnen, Marker-Diff und Replay-Fixtures, vor M4/M5 Upstream-Abgleich; doppelte Hooks entfernen. |
| Datenverlust bei Rename/Move/Delete | mittel | kritisch | No-Replace, identitätsgebundene Bestätigung, Trash, Plattform-Gate, Restore-Test. |
| Remote-Delete außerhalb Scope | mittel | kritisch | Standard aus, serverseitige Rechte pro Operation, Root-Bindung, Race-Tests; Capability bei Lücke sperren. |
| Endlos-Goal / Kosten | mittel | hoch | Ein Scheduler, atomare Budgets, Deadline, Interrupt, verpflichtendes `blocked`. |
| Falscher Erfolg / veralteter Beleg | mittel | hoch | Unabhängiger Prüfer, revisionierte Evidenz, erneute Prüfung, Human-Freigabe. |
| DB-Kollision / schlechter Import | niedrig | kritisch | Profilidentität vor Öffnen, unabhängiger Migrator, konsistentes Backup und getesteter Restore. |
| Irreführende TPS / gebrochene Projektion | mittel | mittel | Fehlwerte offen zeigen; versionsgebundene Fixtures; betroffene Leseansicht deaktivieren statt falsche Daten liefern. |

## Sync, Release und Rückweg

Geplanter Ablauf **ab M0**, keine Befehle in diesem Planlauf ausführen. Einmalig Fork-Historie vom gepinnten Tag ableiten, das vorhandene Gerüst als eigenen Commit übernehmen. Remote `origin` = eigener Fork, `upstream` = `https://github.com/pingdotgg/t3code.git`. CI prüft täglich neue stabile Tags; Integration nur auf einem kurzlebigen Branch, nicht automatisch veröffentlichen.

```sh
git fetch upstream --tags
git switch main && git pull --ff-only origin main
git switch -c "sync/$TAG"
git merge --no-ff --no-commit "$TAG"
git diff --cached --check
git grep -n -F 'Fork add-on(' -- apps packages
git diff --cached "$TAG" -- apps/server/src/persistence/Migrations/
pnpm install --frozen-lockfile
pnpm run check && pnpm run test && pnpm run build
```

`TAG` ist der geprüfte stabile Tag, nicht `latest`. Vor Merge Upstream-Release/Commit-ID protokollieren. CI vergleicht den **gesamten Kandidaten gegen den neuen Tag** (nicht nur den letzten Commit): Upstream-Migrationsdiff leer, an allen übrigen Upstream-Dateien ausschließlich erlaubte Marker-Einzeiler, neue Dateien nur in Registry-Pfaden. Marker-Liste allein übersieht unmarkierte Änderungen. Zusätzlich Kompatibilitätsmatrix, Schema-/Restore-Fixtures und packaged Desktop/CLI mit Wegwerfprofil testen. Fehlende Fixture oder fehlende Capability ist kein bestandener Test. Konflikte nicht pauschal mit `ours` lösen: neues Verhalten zuerst prüfen, dann Hook streichen oder neu platzieren. Bei nicht integrierbarem Stand `git merge --abort`; kein Release.

Erst nach grünen Gates Merge-Commit im Sync-Branch erstellen, PR prüfen, nach `main` integrieren. Fork-eigener Release-Tag (z. B. `bfwht-v0.1.0`); Manifest nennt Fork-Version, Upstream-SHA, Schemaversionen und unterstützte Hosts/Provider. Artefakte signieren, Prüfsummen veröffentlichen; vor erstem Start der neuen Version konsistentes Fork-Profil-Backup. Fehler nach Release: Verteilung stoppen, betroffene Capability deaktivieren, letzte geprüfte Binärversion installieren. Ist deren Schema inkompatibel, beide Prozesse stoppen, aktuelles Profil separat sichern und **passenden Vorab-Snapshot** wiederherstellen (neuere Änderungen bleiben in der Sicherung). Auf geteiltem `main` den Integrations-Merge per `git revert -m 1 <merge-sha>` zurücknehmen, nie History umschreiben. Restore und Smoke-Test sind Teil der Freigabe, nicht erst Teil des Notfalls.

## Offene Entscheidungen mit Vorschlag

| Entscheidung | Vorschlag und Zeitpunkt |
|---|---|
| Native Goals als Ausführer verwenden? | In M0 Interrupt, Resume und genau einen Scheduler nachweisen. Bis dahin explizit getrennte Modi; ohne Nachweis keinen verwalteten Modus für diesen Provider. |
| Welche Projektionsfelder sind stabil genug? | Vor M3 zwei echte, bereinigte Thread-Fixtures gegen den Tag prüfen. Fehlen strukturierte Referenzen, zunächst nur nachweisbare Attachments statt freier Chat-Pfade anzeigen. |
| Was tun bei fehlender Modellzeit? | M2 zunächst „—“; Timing-Erweiterung nur mit belastbaren Starts/Enden und optionalem Contract. |
| Welche Hosts dürfen schreiben? | Pro Operation und OS freigeben, nicht pro Marketing-Plattform. Bei fehlendem sicheren Trash nur Delete auslassen. Remote im ersten Release deaktiviert lassen. |
| Was aus einer später gemergten Files-PR übernehmen? | Vor M5 je Operation Rechte, Containment, Rollback und Altclient-Verhalten gegen dieselbe Matrix prüfen; bestandene Upstream-Funktion verwenden, nur Lücken ergänzen. |
