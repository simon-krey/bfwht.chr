# M4 · Goal-Kern (nicht freigeschaltet)

`goals.mjs`, `dispatch.mjs` und `runner.mjs` verwenden eigene SQLite-Tabellen und keine Upstream-Migrationen. Sie trennen Vorschlag, menschliche Freigabe und überprüften Abschluss. Die Test-Provider zählen echte Start- und Interrupt-Aufrufe; mehrdeutige Restarts werden blockiert. Der Artefaktprüfer liest reguläre Dateien bis 8 MiB aus einem serverseitig gebundenen Linux-Workspace und entwertet Belege nach Dateiersatz. Ohne vertrauenswürdigen Command-Verifier blockiert ein Command-Kriterium.

Nur ein vorab registrierter Turn der aktiven Generation darf den Abschluss prüfen oder einen Nudge reservieren. Ein blockierter, noch nicht bestätigter Vorschlag bleibt freigabepflichtig. Schlägt ein Interrupt fehl, bleibt der Run bis zur Bestätigung gesperrt; erneut pausieren versucht, genau diesen Run zu stoppen.

Produktiv bleiben Goals aus: Es fehlt die exklusive Einbindung in den gepinnten T3-Turn-Lifecycle einschließlich Native-Goal-Ausschluss, Queue-Priorität, Reconciliation und Unterbrechung an der tatsächlichen Send-Grenze. Auch ein genehmigter Command-Executor im T3-Sandbox-Kontext, authentifizierte Tools und die Details-Karte fehlen. Der SQLite-Kern startet selbst keinen Provider und führt keine Prüfkommandos aus.

Tests: `node --test fork/addons/goals/goals.test.mjs`.
