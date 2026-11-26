# Asset Monitor

Ein Dashboard im IBM-Carbon-Stil, das IT-Assets live überwacht, mit Workstations als Hauptbeispiel. Es braucht nur Python 3.9 oder neuer und keine weiteren Pakete.

```bash
python3 server.py                          # http://127.0.0.1:8000
python3 server.py --host 0.0.0.0 --port 8080
```

- **Dieser Rechner** wird als Workstation mit echten Werten aus `/proc` angezeigt: CPU, RAM, Festplatte und Laufzeit.
- Alle anderen Geräte stammen aus `data/assets.json`. Ihre Messwerte sind simuliert und schwanken um die Grundwerte unter `profile`.
- Ab 90 % Auslastung gilt ein Gerät als **Warnung**, ab 97 % Festplattenbelegung als **Kritisch**.
- Geräte werden in `data/assets.json` gespeichert, das Standort-Verzeichnis (inkl. Sperren) in `data/locations.json`.

## Auf Railway hosten

Das Projekt enthält ein `Dockerfile` und eine `railway.json`. Railway baut damit den Container und prüft über `/health`, ob er läuft.

1. **Code zu Railway bringen**, auf einem von zwei Wegen:
   - **GitHub:** Den Ordner `asset-monitor` in ein GitHub-Repository legen. In Railway „New Project“ → „Deploy from GitHub repo“ wählen.
   - **Ohne GitHub:** Die Railway-CLI installieren (`npm i -g @railway/cli`). Dann im Ordner `railway login`, `railway init` und `railway up` ausführen.
2. **Volume anlegen**, damit Geräte und Standorte erhalten bleiben: Im Service ein Volume hinzufügen, **Mount Path `/data`**. Ohne Volume gehen alle Änderungen bei jedem neuen Deploy verloren. Beim ersten Start füllt der Server das leere Volume mit den Startdaten aus `data/`.
3. **Adresse freischalten:** Im Service unter „Settings“ → „Networking“ → „Generate Domain“. Danach ist der Monitor unter `https://<name>.up.railway.app` erreichbar.
4. Optional die Variable **`LOCAL_NAME`** setzen, z. B. `Railway-Server`. Das ist der Name, unter dem der Cloud-Server selbst im Inventar erscheint.

| Variable | Standard | Zweck |
|---|---|---|
| `PORT` | setzt Railway | Port, auf dem der Server lauscht (dann auf `0.0.0.0`) |
| `DATA_DIR` | `/data` im Container | Ordner für `assets.json` und `locations.json` |
| `LOCAL_NAME` | Rechnername | Anzeigename des Servers im Inventar |

**Wichtig:**
- **Kein Login:** Wer die Adresse kennt, kann Geräte und Ordner ändern und löschen.
- **„Dieser Rechner“ ist in der Cloud der Railway-Container**, nicht dein PC.
- **Eine Instanz:** Den Service nur mit einer Instanz betreiben. Die Daten liegen in Dateien und im Speicher des Prozesses.

## API

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/health` | Lebenszeichen für Railway |
| GET | `/api/assets` | alle Assets mit aktuellen Werten und dem Standort-Verzeichnis |
| GET | `/api/assets/<id>` | ein Asset inkl. Verlauf der letzten 15 Minuten (`history.t/cpu/mem`) |
| POST | `/api/assets` | Asset anlegen (Pflicht: `name`, `type`, `ram_gb`, `disk_gb`, optional `site`, `dept`) |
| PUT | `/api/assets/<id>` | Asset bearbeiten (gleiche Felder wie beim Anlegen) |
| DELETE | `/api/assets/<id>` | Asset entfernen |
| GET | `/api/locations` | Standort-Verzeichnis |
| POST | `/api/locations` | Standort (`site`) oder Abteilung (`site` + `dept`) anlegen |
| PATCH | `/api/locations` | Ordner umbenennen (`site`, optional `dept`, `name`) |
| DELETE | `/api/locations` | Ordner löschen (`site`, optional `dept`, bei Inhalt `move_to`) |
| POST | `/api/locations/move` | Ordner verschieben (`site`, optional `dept`, `to_site`; ohne `to_site` als eigener Standort) |
| POST | `/api/locations/lock` | Ordner sperren/entsperren (`site`, optional `dept`, `locked`, optional `all` für Standort samt Abteilungen) |
# asset-monitor
