# ADR 003 – Coordinator und Worker

Stand: 2026-12-24 · Phase 2 und Anfang von Phase 3 des Plattformplans. Baut auf ADR 001
(Postgres + pgvector, Rust) und ADR 002 (Schema des Katalogs) auf. Code: `server/`.

## Entscheidungen

| Thema | Entscheidung |
|---|---|
| Aufbau | ein Coordinator (axum), beliebig viele Worker, die sich Arbeit holen; Worker brauchen nur ausgehendes HTTP |
| Warteschlange | in Postgres (`FOR UPDATE SKIP LOCKED`), kein Redis: Ergebnis und Aufgabenstand in einer Transaktion |
| Verteilung | Job → Aufgaben (bis 50 Aufnahmen oder 2 h Audio), befristet verliehen (Lease, 120 s, wird durch jede Lieferung und einen Herzschlag verlängert) |
| Lieferung | je Aufnahme, zusammen mit `run_coverage`; doppelte Lieferungen ändern nichts |
| Lease verloren | Antwort 409, der Worker lässt die Aufgabe fallen; Abbrechen funktioniert genauso |
| Absturz | verdächtig ist die Aufnahme, die gerade dran war; nach 3 verlorenen Leases wird sie als Fehler notiert, nach 3 solchen in Folge scheitert die Aufgabe |
| Störung drumherum | NAS weg (Ordner fehlt oder ist leer) oder kurz kein Netz: Aufgabe zurück, eine Minute später wieder; kein Fehler der Aufnahme. Grenze: Ist ein Worker länger als die Lease vom Coordinator getrennt, zählt das wie ein Absturz |
| Veraltete Ergebnisse | Neue Audiodaten oder eine neue Standortposition löschen die betroffenen Ergebnisse und nehmen laufenden Aufgaben die Lease; vom alten Stand kommt nichts mehr an |
| Lauf | Schlüssel wie in Lite (`BirdnetParams::spec`, `RunSpec::key`); der erste Worker legt das Modell des Jobs fest |
| Audio | bleibt im Datenordner, nur gelesen; Worker lesen direkt oder über HTTP |
| Zugang | Tokens mit Rolle (admin / user / worker), gespeichert als SHA-256; ein Token je Person, Konten (OIDC) später |
| Projektrollen | Mitglied und Manager (`project_member`). Jede Anfrage in ein Projekt geht durch `people::allow`; ein Test ruft jede Adresse als Fremder auf und zählt mit, ob eine fehlt |
| Fremde Projekte | antworten wie nicht vorhandene (404), damit IDs nichts verraten |
| Ordner einbinden | nur Administratoren: Wer das darf, erreicht alles unter dem Datenordner |
| Reihenfolge der Jobs | nur Administratoren: Alle Projekte teilen sich die Worker |
| Umstieg | Vorhandene Nutzer-Tokens werden Mitglied aller vorhandenen Projekte, niemand verliert Zugriff |

Das frühere Node-Gerüst in `platform/` (Keycloak, Redis; Jobs nur simuliert) ist damit abgelöst und gelöscht.
Zuletzt enthalten in Commit 9295dfa7.

## Lite als Client

| Thema | Entscheidung |
|---|---|
| Kopie statt Fernzugriff | Lite legt Aufnahmen, Standorte, Läufe und Detektionen im eigenen Katalog ab. Browse, Review und Analyse bleiben unverändert und gehen auch ohne Verbindung |
| Zuordnung | über `uid`; Läufe über den Lauf-Schlüssel, damit hier und dort Gerechnetes ein Lauf ist |
| Abgleich | `GET /state` nennt Prüfsummen, geholt wird nur, was sich unterscheidet. `run_coverage.server_done_at` trennt kopierte Ergebnisse von eigenen; eigene werden nie ersetzt |
| Aufnahmeliste | Prüfsumme je 1000 IDs (`/recordings/blocks`); nur geänderte Blöcke kommen noch einmal |
| Eigene Änderungen | Eine Zeile wird nur neu geschrieben, wenn sie sich auf dem Server geändert hat |
| Standorte | Position, Höhe und Notizen gehen in beide Richtungen. Beide Seiten geändert: der Server gilt, Lite nennt, was ersetzt wurde. `was` im PATCH verhindert, dass eine Änderung dazwischen verloren geht |
| Ort der Ergebnisse | `run_coverage.place` hält Position und Woche fest, mit denen der Ortsfilter gerechnet hat. Weichen sie ab, wird die Aufnahme neu gerechnet; der Lauf-Schlüssel bleibt |
| Labels teilen | je Verbindung einzuschalten, vorher bleiben sie hier. Fortlaufende Nummer je Projekt, vergeben unter Sperre; wer Nummer n gesehen hat, kennt alle davor |
| Zwei ändern dasselbe Label | die erste Änderung gilt, eine Bearbeitung schlägt eine Löschung. Dieselbe Detektion ergibt ein Label, auch wenn zwei gleichzeitig entscheiden |
| Was ein Label ist | Bezug zur Detektion über Lauf, Zeit und Klasse, nicht über IDs. Messwerte (`measure`, `snr`) zählen nicht: der Editor misst jedes Label beim Öffnen, sonst gälte Ansehen als Ändern |
| Audio | Ausschnitte und Bilder rechnet der Coordinator, ganze Dateien holt Lite erst beim Öffnen oder Analysieren |
| Verwaltung | in Lite statt in einer eigenen Weboberfläche: Verbindung und Anmeldung gibt es dort schon. `server_admin` reicht nur Adressen der Verwaltung durch |
| Token | im Schlüsselbund des Systems, nicht im Projekt; `http://` nur im lokalen Netz |

## Befunde

- **Deadlock beim Fertigwerden:** Ändert eine Transaktion eine `task`-Zeile zweimal, prüft Postgres den
  Fremdschlüssel erneut und sperrt den Job mit `KEY SHARE`. Zwei Aufgaben, die gleichzeitig enden, warten dann
  aufeinander, wenn beide `FOR UPDATE` wollen. Jobs werden deshalb mit `FOR NO KEY UPDATE` gesperrt.
- **Lange Aufnahmen:** Worker dekodieren und resampeln stückweise (`aw_birdnet::stream`). Die Fenster sind
  Abtastwert für Abtastwert gleich wie aus der ganzen Datei; 90 min FLAC brauchen 0,4 GB samt Modell.
- **Gleiche Ergebnisse** wie `birdnet-cli` (ohne Geo-Filter): 20 kurze Aufnahmen mit 24 Detektionen identisch; eine
  Aufnahme von 90 min mit 2492 Detektionen gleich, Scores bis auf 1,3 · 10⁻⁶.
- **Kopie in Lite** (100 000 Aufnahmen, 1 Mio. Detektionen, Debug-Build auf belastetem Rechner): erstes Mal 139 s,
  ohne Änderung 0,5 s, 500 neue Ergebnisse 2,6 s, eine geänderte Aufnahme 0,9 s (ohne Blöcke 20 s).
- **50 000 geteilte Labels** in dieser Kopie (Release): kommen in etwa 7 s, ohne Änderung 0,5 s, eines geändert 2,5 s,
  weil jedes eigene Label verglichen wird. Die Detektion zu einem Label muss über die Aufnahme gesucht werden; SQLite
  nahm von sich aus den Index über Lauf und Klasse, 18 statt 0,3 ms je Label (`CROSS JOIN` legt die Reihenfolge fest).
- **IDs von Detektionen** dürfen in SQLite nicht wiederkehren (`AUTOINCREMENT`): Labels nennen ihre Detektion.

## Offen

- Verschobene Dateien wiedererkennen (`quick_hash` ist gespeichert; Lite kann es schon), Uhr-Perioden,
  Importprofil nachträglich ändern.
- BirdNET auf der GPU, Perch-Embeddings und Suche mit pgvector.
- Arbeit unter Menschen verteilen (wer prüft welche Aufnahmen), nur lesende Mitglieder. Wer teilt, darf alle geteilten Labels des Projekts ändern.
- Projekte und Ordner umbenennen oder löschen.
- Nicht geteilt: „unsicher“, Namen eigener Ebenen, in Lite angelegte Standorte und neue Zuordnungen, Standortnamen.
