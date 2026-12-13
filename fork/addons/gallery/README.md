# M3 · Lesende Galerie

Die Galerie liest ausschließlich strukturierte `attachments[]` aus der nativen Nachrichtenprojektion des gepinnten Upstreams. Sie filtert aktive physische Projekte und Threads vor Zählung und Paginierung. Doppelte Referenzen werden pro Thread zusammengefasst. Der Cursor bleibt bei gleichen Zeitstempeln eindeutig und ist an den Scope gebunden; Seiten bilden jedoch keinen eingefrorenen Snapshot über mehrere Anfragen. Es gibt keine zweite Datenbank, keine Migration, keine Suche in Markdown und keine vererbten Fork-Referenzen.

Die Galerie ist in den Thread-Details und in den Projekteinstellungen verfügbar. Bei gruppierten Projekten kann dort ein einzelner Checkout ausgewählt werden. Die HTTP-Route erfordert eine Same-Origin-Browser-Sitzung mit `orchestration:read` und `environment:maintain`. Jeder Medienabruf prüft Sitzung, Projekt, Thread und referenzierte Attachment-ID. Ausgewählte Rasterformate erscheinen als Vorschau, HTML wird heruntergeladen. Fehlende Dateien erscheinen als Platzhalter.

`node --test fork/addons/gallery/*.test.mjs` prüft Cursor, Filter und SQLite-Read-only-Zugriff. `node fork/smoke-cli.mjs <kandidat>` prüft die HTTP-Integration mit Wegwerfdaten, einschließlich Sitzungsrechten, Projekt-/Thread-Grenzen, fehlenden Medien und Originalbytes.
