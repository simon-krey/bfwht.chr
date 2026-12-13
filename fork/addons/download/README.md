# M1 · Workspace-Download

Der bestehende Dateibaum bietet den Download unabhängig von der Vorschau an. Für Same-Origin-Browser mit `filesystem:read` und `environment:maintain` ermittelt die Fork-Route das Projekt oder den Worktree serverseitig und öffnet nur eine reguläre Datei innerhalb dieses Roots. Der 60-Sekunden-Grant bindet Sitzung, Projekt, Pfad und Dateiidentität. Bei Abruf werden diese erneut geprüft. Die Upstream-Asset-Antwort streamt die Originalbytes mit Attachment-Disposition und `nosniff`; der Browser puffert sie nicht als JavaScript-Blob.

Ein Server ohne Fork-Route behält den bestehenden T3-Download. Ein Same-Origin-Fork-Server meldet fehlende Berechtigung am Capability-Endpunkt dagegen mit `403`: Der Client blendet die Aktion aus, statt auf den breiteren Upstream-Download zurückzufallen. Der Fork ändert weder den Upstream-Vertrag `assetsCreateUrl` noch seine Autorisierungsregeln. Andere Origins und Bearer-Sitzungen erhalten die Fork-Capability nicht.

`fork/smoke-cli.mjs` prüft den tatsächlichen Server mit Wegwerfprofilen: Markdown, Code, CSV, HTML, unbekannter Binärtyp, leere und große Dateien, Abbruch, Worktree, fremde/archivierte Projektbindung, fehlender Scope und Sitzungstrennung. Desktop-Verhalten separat prüfen.
