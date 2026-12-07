# cwlm-viewer – cadwork Produktionslisten auf iPad/iPhone

- **`app/`** (Web-App/PWA): öffnet `.cwlm`-Listen **direkt** auf iPad/iPhone. Dort kann man sie abhaken, sortieren und die Spalten auswählen.
- **`converter/cwlm2json.py`** (optional, Windows-PC mit cadwork): wandelt `.cwlm` in `.json` um.
  Die App braucht ihn nicht mehr. Er dient als Referenz und zum Prüfen; die App öffnet auch diese `.json`-Dateien.

## Wie die App eine .cwlm liest

Eine `.cwlm` ist ein ZIP mit einer Firebird-2.5-Datenbank (`CONTENT_3D.FDB`, ~27 MB, On-Disk-Structure 11.2).
`app/cwlm-reader.js` liest sie ohne Server und ohne Firebird, in reinem JavaScript:

1. ZIP entpacken (`DecompressionStream`, ab iOS 16.4)
2. Datenbankseiten durchgehen: Pointer-Pages → Data-Pages → Datensätze (Run-Length-komprimiert, teils fragmentiert)
3. Systemtabellen `RDB$RELATIONS`, `RDB$RELATION_FIELDS` und `RDB$FORMATS` liefern Tabellennamen, Spaltennamen sowie Typ und Position jedes Feldes
4. Blobs (Feldbeschreibungen, Listen-Einstellung als XML) über die Blob-ID auflösen
5. Liste genau wie `cwlm2json.py` aufbereiten

Gegen den Python-Konverter (offizielles Firebird) geprüft: Alle 55 Listen aus dem Projekt 25.0044 stimmen überein.
Dauer: etwa 0,2–0,6 s pro Liste.
Die festen Offsets der Systemtabellen gelten für Firebird 2.x (cadwork 2025). Liefert eine neue cadwork-Version
ein anderes Datenbankformat, meldet die App „Datenbankformat nicht unterstützt“, statt falsche Werte anzuzeigen.

Gelesen werden:
- `CWLM_MODELS` – ein Datensatz pro Bauteil (Masse, Mengen, PL-Nr., …)
- `CW_ATTRIBUTES` / `CW_MATERIALS` – Texte zu Name, Gruppe, Untergruppe, Bemerkung, EDV-Code, User1–10, Material
- `CWLM_GENERAL_DATA` – Projektdaten und die **Listen-Einstellung** (XML): sichtbare Spalten, Spaltennamen,
  Einheiten, Nachkommastellen, Sortierung, Summenzeilen. Der Viewer übernimmt diese Einstellung als Standard.

## 3D-Listen (.3dlm)

Eine `.3dlm` ist ein ZIP mit genau zwei Dateien:
- `liste.cwlm` – die Produktionsliste wie bisher
- `teile.btlx` – BTLx (2.x) der Teile dieser Liste: Bearbeitungen, Masse und Form (`<Shape>`)

Die App liest die Liste wie eine `.cwlm` und ordnet jeder Zeile über die **PL-Nr.**
(`SingleMemberNumber` in der BTLx) ein Teil zu. Zeilen mit Teil bekommen einen **Plan-Knopf**
(auch im Detailblatt). Der Plan zeigt das Teil in 3D (`viewer3d.js`, three.js in `vendor/three/`):
- Ansichten 3D / Seite / Oben / Stirn, Röntgen, Masse und L/B/H ein- und ausblendbar
- rechteckige Teile (nur gerade Abschnitte): L/B/H ausgeblendet, einblendbar
- andere Teile: L/B/H, Masskette der Formkanten (schräge Abschnitte), Winkel/Neigung,
  Positionen der Bearbeitungen ab Teilanfang mit Nummern und eine Tabelle aller Bearbeitungen

Die Masse rechnet die App aus der BTLx; in cadwork werden keine Masse gesetzt.
Die Form ist so gut wie `<Shape>` in der BTLx. cadwork schreibt dort nur die Hülle; damit Zapfen,
Schwalbenschwänze und Bohrungen sichtbar werden, muss der HZ-Listen-Export das fertige Netz einsetzen.
Eine `.cwlm` ohne BTLx funktioniert wie bisher (ohne Plan-Knopf).

## Konverter (optional)

Für die App nicht mehr nötig. Nützlich, um Listen als JSON weiterzuverarbeiten oder den Reader zu prüfen.

Voraussetzung: Python 3, `pip install fdb`, cadwork installiert.

```bash
python cwlm2json.py "C:\...\HZ_Listen"
```

- Ordner: konvertiert alle `.cwlm`, deren `.json` fehlt oder älter ist; die `.json` landet neben der `.cwlm`.
- `--out ORDNER`: anderer Zielordner, z. B. der Nextcloud-Sync-Ordner.
- `-r`: Unterordner mit durchsuchen. `--log DATEI`: Meldungen in eine Log-Datei schreiben.
- `--force`: alle neu konvertieren. `--fb PFAD`: Ordner mit `fbembed.dll` angeben.

### Geplante Aufgabe (eingerichtet am 19.10.2026)

- Aufgabe **„cwlm-viewer Konverter“** in der Windows-Aufgabenplanung, Benutzer `dominik.wicki`
- Läuft bei Anmeldung und danach stündlich zur vollen Stunde (verpasste Läufe werden nachgeholt)
- Überwacht `C:\Users\dominik.wicki\Nextcloud_Montage\_Ruestcenter_Listen` inkl. Unterordnern
- Läuft unsichtbar mit `pythonw.exe`; Log: `%LOCALAPPDATA%\cwlm-viewer\cwlm2json.log`
- Die `.json` wird zuerst als `.tmp` geschrieben und dann umbenannt, damit Nextcloud keine halbe Datei hochlädt

Sofort ausführen statt auf den nächsten Lauf warten:

```bash
schtasks /run /tn "cwlm-viewer Konverter"
```

Entfernen: `schtasks /delete /tn "cwlm-viewer Konverter"`

Achtung: Die Aufgabe läuft nur, solange dieser PC an ist, du angemeldet bist und der Nextcloud-Client synchronisiert.
Für den Dauerbetrieb eignet sich besser ein immer laufender Rechner mit cadwork 2025, Python + `fdb` und Nextcloud-Client.

## App

Statische Dateien ohne externe Abhängigkeiten. Muss über **HTTPS** ausgeliefert werden
(Offline-Modus/Service-Worker funktionieren nur über HTTPS). Lokal testen:

```bash
python -m http.server 8765 --directory app
```

Auf dem iPad: Seite in Safari öffnen → Teilen → **Zum Home-Bildschirm**.
**Liste öffnen** → Dateien-App → Nextcloud → `.cwlm` wählen (auch mehrere; `.json` vom Konverter geht ebenfalls).

Funktionen:
- Darstellung wie in cadwork: gleiche Teile zusammengefasst, Sortierung und Summenzeilen gemäss Listen-Einstellung
- Abhaken per Tipp auf das Kästchen; Tipp auf die Zeile → Details mit Zähler für Teilmengen (z. B. 5 / 18)
- Suche, Filter „Nur offene“, Fortschritt pro Liste
- Tipp auf Spaltenkopf sortiert; „Ansicht“: Spalten ein/aus, Reihenfolge, Sortierstufen, Summenzeilen, cadwork-Standard wiederherstellen
- Spalten- und Sortier-Einstellung gilt für alle Listen desselben Typs
- Listen und Abhak-Status bleiben **lokal auf dem Gerät** (IndexedDB/localStorage), funktioniert offline

Einschränkung: Der Abhak-Status wird derzeit nicht zwischen Geräten synchronisiert.

## Android-App (Test-APK)

`android/` ist eine schlanke Android-Hülle: eine WebView, die genau die Web-App aus `app/` anzeigt.
Sie läuft **komplett lokal**:
- Beim Build werden `index.html` und `cwlm-reader.js` zu einer einzigen Seite zusammengefügt.
- Die App übergibt diese Seite direkt an die WebView, lädt also keine Adresse.
- Netzwerk braucht sie nur für den Arbeitsordner auf dem Netzlaufwerk.
- Das Einlesen der `.cwlm` passiert auf dem Gerät.

Zusätzlich zur Web-App:
- **Arbeitsordner auf dem Windows-Netzlaufwerk** (siehe unten)
- **Liste öffnen** zeigt die Android-Dateiauswahl (inkl. Nextcloud, wenn die Nextcloud-App installiert ist)
- In der Nextcloud-App: Datei → **Öffnen mit… / Teilen → Rüstcenter Listen**
- Die **Zurück-Taste** schliesst Dialog → Liste → App

### Arbeitsordner (Netzlaufwerk)

In der Übersicht → **Arbeitsordner einrichten**:
- **Ordner:** z. B. `\\fileserver.firma.local\daten\Ruestcenter`. Am besten den vollständigen Servernamen oder die IP-Adresse eintragen, denn Android kennt kurze Windows-Namen oft nicht.
- **Anmeldung:** Domäne (optional), Benutzer und Passwort.
- **Netz:** Das Gerät muss im Firmen-WLAN sein (SMB, Port 445).
- **Passwort:** Es wird mit dem Android-Schlüsselspeicher verschlüsselt und nur auf dem Gerät gespeichert.

Ablauf:
- **Durchsuchen:** Beim Start und per Knopf ⟳ durchsucht die App den Ordner inkl. Unterordnern (bis 4 Ebenen) nach `.cwlm`.
- **Ausstehend:** Neue Listen werden geladen und erscheinen unter **Ausstehende Rüstlisten**, gruppiert nach Projekt (Projektnummer und -name aus der Liste). Sie sind danach auch ohne WLAN verfügbar.
- **Erledigt:** **✓ Erledigt** (auf der Karte oder in der geöffneten Liste) verschiebt die Datei auf dem Netzlaufwerk in den Unterordner `Erledigt` ihres Ordners. Den Ordner legt die App bei Bedarf an. Dafür braucht der Benutzer Schreibrechte.
- **Wieder öffnen:** Im Bereich **Erledigt** verschiebt **Wieder öffnen** die Datei zurück.
- **Unverändert:** Bereits geladene Listen erkennt die App an Grösse und Änderungsdatum wieder. Nur neue oder geänderte Dateien werden neu geladen.

Technik:
- **SMB-Client:** `android/src/.../SmbBridge.java` mit [smbj](https://github.com/hierynomus/smbj) (SMB 2/3).
- **Kürzung von BouncyCastle:** `build.py` nimmt aus BouncyCastle nur die Klassen, die smbj braucht (per `jdeps`). Ausserdem entfernt es das Attribut `MethodParameters`, an dem D8 aus build-tools 34 abstürzt.
- **Getestet:** Am PC hat die Kombination eine SMB-3.1.1-Verbindung aufgebaut und die NTLM-Anmeldung durchgeführt.

Bauen (ohne Android Studio/Gradle; Werkzeuge liegen unter `%LOCALAPPDATA%\cwlm-build`):

```bash
python cwlm-viewer/android/build.py
```

Ergebnis: `android/build/ruestcenter-listen-debug.apk` (ca. 470 KB), Android 9 oder neuer.
Ältere Android-Versionen bringen eine eigene BouncyCastle mit, die mit der SMB-Anmeldung kollidiert.
Die Java-Bibliotheken (smbj, asn-one, mbassador, slf4j-api, bcprov) liegen unter `%LOCALAPPDATA%\cwlm-build\dl\libs`.
Die Seite wird bei jedem Build neu aus `app/` erzeugt. Änderungen an der Web-App brauchen also nur einen neuen Build.
Kann die Seite nicht geladen werden, zeigt die App eine eigene Fehlermeldung mit Fehlercode statt „Webseite nicht verfügbar“.

Installieren:
1. APK aufs Handy bringen, z. B. über Nextcloud, USB oder per Mail
2. Antippen; Android fragt einmalig, ob der Datei-App/Nextcloud das Installieren „unbekannter Apps“ erlaubt werden soll
3. Play Protect kann warnen, weil die App nicht aus dem Play Store stammt → „Trotzdem installieren“

Hinweise:
- Signiert mit einem **Debug-Schlüssel** (`%LOCALAPPDATA%\cwlm-build\debug.keystore`). Updates lassen sich nur mit demselben
  Schlüssel über die alte Version installieren; geht er verloren, muss die App erst deinstalliert werden (Abhak-Status geht verloren).
- Für neue Versionen in `AndroidManifest.xml` `versionCode` erhöhen.
- Test-Build: Die WebView ist per `chrome://inspect` am PC untersuchbar (USB-Debugging).

## Hosting auf dem internen Webserver

### 1. Dateien kopieren
Den Inhalt von `app/` in einen Ordner des Webservers kopieren
(`index.html`, `sw.js`, `cwlm-reader.js`, `viewer3d.js`, `vendor/`, `manifest.webmanifest`, `icon*.png`, `icon.svg`, `web.config`).
Es braucht **keine** Datenbank, kein PHP und kein Node, nur statische Dateien.
Die Listen-Daten liegen nicht auf dem Server, sondern kommen aus Nextcloud direkt auf das iPad.

### 2. Webserver einstellen
- **MIME-Typ** `.webmanifest` → `application/manifest+json`. IIS kennt ihn nicht von selbst; dafür ist die `web.config` beigelegt.
  - nginx: `types { application/manifest+json webmanifest; }`
  - Apache: `AddType application/manifest+json .webmanifest`
- **Cache-Control: no-cache** für `index.html` und `sw.js`, damit Updates ankommen. In der `web.config` ist das schon gesetzt.
- Keine Anmeldung vor die Seite schalten (oder nur eine, die Safari dauerhaft speichert). Die Seite enthält keine Projektdaten.

### 3. HTTPS mit einem Zertifikat, dem das iPad vertraut
Offline-Modus und „Zum Home-Bildschirm“ funktionieren nur über HTTPS mit gültigem Zertifikat. Zwei Wege:

- **A. Öffentlicher Name + Let's Encrypt (empfohlen):** z. B. `listen.schaerholzbau.ch`.
  - Der Name zeigt im internen DNS auf die interne IP des Servers.
  - Das Zertifikat kommt von Let's Encrypt über die **DNS-Challenge**, weil der Server von aussen nicht erreichbar sein muss. Unter Windows z. B. mit win-acme, unter Linux mit certbot/acme.sh.
  - Die iPads brauchen dabei nichts zu installieren.
- **B. Zertifikat der eigenen Firmen-CA:**
  - Das Stammzertifikat muss per MDM-Profil auf die iPads.
  - Danach muss man es unter *Einstellungen → Allgemein → Info → Zertifikatsvertrauenseinstellungen* aktivieren.
  - Ein selbstsigniertes Zertifikat ohne diesen Schritt geht nicht.

### 4. Netzwerk
Das WLAN im Rüstcenter muss den Server erreichen. Nach dem ersten Laden läuft die App auch ohne Verbindung.

### 5. Einrichtung auf dem iPad
1. Safari öffnen → `https://<servername>/` → Teilen → **Zum Home-Bildschirm**.
   - Nur so bleiben Listen und Abhak-Status dauerhaft gespeichert.
   - In einem normalen Safari-Tab kann iOS die Daten nach einigen Tagen ohne Nutzung löschen.
2. Die **Nextcloud-App** installieren und mit einem Konto anmelden, das den Ordner `_Ruestcenter_Listen` sieht.
   - Am besten ein eigener Rüstcenter-Benutzer, mit dem der Ordner geteilt wird.
   - Nextcloud erscheint dann in der Dateien-App, und „Liste öffnen“ kann direkt darauf zugreifen.

### Updates der App
Neue Dateien auf den Server kopieren und in `sw.js` die Versionsnummer erhöhen (`cwlm-viewer-v1` → `v2`).
Die iPads holen die neue Version beim nächsten Öffnen mit Netzverbindung und zeigen sie ab dem darauffolgenden Start an.
