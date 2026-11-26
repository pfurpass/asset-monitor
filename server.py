#!/usr/bin/env python3
"""Asset Monitor – kleiner HTTP-Server ohne externe Abhängigkeiten.

Start:  python3 server.py            (Port 8000, nur lokal erreichbar)
        python3 server.py --port 8080 --host 0.0.0.0
Cloud (z. B. Railway): PORT wird aus der Umgebung gelesen, dann lauscht der Server auf 0.0.0.0.
        DATA_DIR legt den Datenordner fest (z. B. ein Volume unter /data).
        LOCAL_NAME gibt dem Server-Rechner im Inventar einen lesbaren Namen.

Liefert die Oberfläche aus ./static und eine JSON-API:
  GET  /api/assets          alle Assets inkl. aktueller Messwerte und Verlauf
  GET  /api/assets/<id>     ein Asset
  POST /api/assets          neues Asset anlegen (JSON-Body)
  DELETE /api/assets/<id>   Asset entfernen

Der Rechner, auf dem der Server läuft, erscheint als echte Workstation mit
Live-Werten aus /proc (Linux). Alle anderen Assets sind Beispieldaten, deren
Messwerte simuliert werden.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import random
import re
import shutil
import socket
import threading
import time
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent
STATIC = BASE / "static"
SEED_DIR = BASE / "data"                                   # mitgelieferte Startdaten
DATA_DIR = Path(os.environ.get("DATA_DIR") or SEED_DIR)    # Speicherort, z. B. ein Railway-Volume unter /data
DATA_FILE = DATA_DIR / "assets.json"
HISTORY_LEN = 450          # 15 Minuten bei 2 s Takt
TICK_SECONDS = 2.0
IPV4 = re.compile(r"(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)")
TYPES = ["Workstation", "Laptop", "Server", "Thin Client", "Drucker", "Netzwerk"]

lock = threading.Lock()
assets: dict[str, dict] = {}
live: dict[str, dict] = {}  # Messwerte je Asset-ID


# ---------------------------------------------------------------- lokale Werte
class LocalProbe:
    """Liest CPU, RAM, Disk und Uptime des eigenen Rechners."""

    def __init__(self) -> None:
        self.prev = self._cpu_times()

    @staticmethod
    def _cpu_times():
        try:
            with open("/proc/stat") as f:
                parts = [int(x) for x in f.readline().split()[1:]]
            idle = parts[3] + (parts[4] if len(parts) > 4 else 0)
            return idle, sum(parts)
        except OSError:
            return None

    def cpu(self) -> float:
        cur = self._cpu_times()
        if not cur or not self.prev:
            return random.uniform(5, 30)
        d_idle, d_total = cur[0] - self.prev[0], cur[1] - self.prev[1]
        self.prev = cur
        return 0.0 if d_total <= 0 else max(0.0, min(100.0, 100 * (1 - d_idle / d_total)))

    @staticmethod
    def mem() -> tuple[float, float]:
        try:
            info = {}
            with open("/proc/meminfo") as f:
                for line in f:
                    k, v = line.split(":", 1)
                    info[k] = int(v.split()[0])
            total = info["MemTotal"]
            avail = info.get("MemAvailable", info.get("MemFree", 0))
            return 100 * (1 - avail / total), total / 1024 / 1024
        except (OSError, KeyError, ValueError):
            return random.uniform(30, 60), 16.0

    @staticmethod
    def disk() -> tuple[float, float]:
        u = shutil.disk_usage("/")
        return 100 * u.used / u.total, u.total / 1024**3

    @staticmethod
    def uptime() -> int:
        try:
            with open("/proc/uptime") as f:
                return int(float(f.read().split()[0]))
        except OSError:
            return int(time.time() - START)

    @staticmethod
    def cpu_model() -> str:
        try:
            with open("/proc/cpuinfo") as f:
                for line in f:
                    if line.startswith("model name"):
                        return re.sub(r"\s+", " ", line.split(":", 1)[1]).strip()
        except OSError:
            pass
        return platform.processor() or platform.machine()


def local_ip() -> str:
    try:
        return socket.gethostbyname(socket.gethostname())
    except OSError:
        return "127.0.0.1"


START = time.time()
probe = LocalProbe()
LOCAL_ID = "local"


def local_asset() -> dict:
    mem, ram_gb = probe.mem()
    disk, disk_gb = probe.disk()
    return {
        "id": LOCAL_ID,
        "name": os.environ.get("LOCAL_NAME") or socket.gethostname(),   # in der Cloud z. B. "Railway-Server"
        "type": "Workstation",
        "owner": "Dieser Rechner",
        "location": "Lokal",
        "os": platform.platform(terse=True),
        "ip": local_ip(),
        "cpu_model": f"{probe.cpu_model()} · {os.cpu_count()} Threads",
        "ram_gb": round(ram_gb),
        "disk_gb": round(disk_gb),
        "serial": "—",
        "online": True,
        "real": True,
    }


# ---------------------------------------------------------------- Daten
def ensure_data_dir() -> None:
    """Legt den Datenordner an. Ist er leer (z. B. neues Volume), werden die Startdaten hineinkopiert."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    for name in ("assets.json", "locations.json"):
        target, seed = DATA_DIR / name, SEED_DIR / name
        if not target.exists() and seed.exists() and seed.resolve() != target.resolve():
            shutil.copyfile(seed, target)
    if not DATA_FILE.exists():
        DATA_FILE.write_text("[]", encoding="utf-8")


def load_assets() -> None:
    with open(DATA_FILE, encoding="utf-8") as f:
        items = json.load(f)
    assets.clear()
    assets[LOCAL_ID] = local_asset()
    for a in items:
        assets[a["id"]] = a


def save_assets() -> None:
    items = [a for a in assets.values() if not a.get("real")]
    tmp = DATA_FILE.with_suffix(".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=2)
    tmp.replace(DATA_FILE)


# ---------------------------------------------------------------- Standorte
# Verzeichnis: Standort -> Abteilungen. Wird in data/locations.json gespeichert, damit es auch
# leere Ordner gibt. Ein Asset verweist über sein Feld "location" ("Hamburg · Disposition") darauf.
LOC_FILE = DATA_DIR / "locations.json"
SEP = " · "
NO_SITE = "Ohne Standort"
locations: dict[str, list[str]] = {}
locked: set[str] = set()   # gesperrte Ordner: "Hamburg" oder "Hamburg|IT"


def lock_key(site, dept=None) -> str:
    return f"{site}|{dept}" if dept else site


def is_locked(site, dept=None) -> bool:
    """Sperren gelten immer nur für den Ordner selbst, nicht für seine Abteilungen.
    Standorte des lokalen Rechners sind immer gesperrt (ihre Abteilungen nicht)."""
    if dept is None and site in protected_sites():
        return True
    return lock_key(site, dept) in locked


def lock_error(site, dept=None) -> str:
    name = dept or site
    if dept is None and site in protected_sites():
        return f"{site} wird automatisch erfasst und ist immer gesperrt."
    return f"{name} ist gesperrt. Zuerst entsperren."


def split_loc(loc) -> tuple[str | None, str | None]:
    parts = [p.strip() for p in str(loc or "").split(SEP) if p.strip() and p.strip() != "—"]
    return (parts[0] if parts else None), (SEP.join(parts[1:]) or None)


def join_loc(site, dept) -> str:
    if not site:
        return "—"
    return f"{site}{SEP}{dept}" if dept else site


def register_loc(site, dept) -> bool:
    if not site:
        return False
    changed = False
    if site not in locations:
        locations[site] = []
        changed = True
    if dept and dept not in locations[site]:
        locations[site].append(dept)
        changed = True
    return changed


def protected_sites() -> set[str]:
    """Standorte des lokalen Rechners werden automatisch erfasst und sind geschützt."""
    return {split_loc(a["location"])[0] for a in assets.values() if a.get("real")} - {None}


def load_locations() -> None:
    locations.clear()
    if LOC_FILE.exists():
        with open(LOC_FILE, encoding="utf-8") as f:
            for item in json.load(f).get("sites", []):
                locations[item["name"]] = list(item.get("depts", []))
                if item.get("locked"):
                    locked.add(item["name"])
                for d in item.get("locked_depts", []):
                    if d in locations[item["name"]]:
                        locked.add(lock_key(item["name"], d))
    changed = not LOC_FILE.exists()
    for a in assets.values():
        changed |= register_loc(*split_loc(a.get("location")))
    if changed:
        save_locations()


def save_locations() -> None:
    data = {"sites": [{"name": k, "depts": sorted(v, key=str.lower), "locked": k in locked,
                       "locked_depts": sorted(d for d in v if lock_key(k, d) in locked)}
                      for k, v in sorted(locations.items(), key=lambda kv: kv[0].lower())]}
    tmp = LOC_FILE.with_suffix(".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    tmp.replace(LOC_FILE)


def locations_payload() -> list[dict]:
    prot = protected_sites()
    return [{"name": k, "depts": sorted(v, key=str.lower), "protected": k in prot, "locked": k in locked or k in prot,
             "locked_depts": sorted(d for d in v if lock_key(k, d) in locked)}
            for k, v in sorted(locations.items(), key=lambda kv: kv[0].lower())]


def clean_folder_name(raw) -> tuple[str, str | None]:
    """Prüft einen Ordnernamen. Liefert (Name, Fehlermeldung)."""
    name = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not name:
        return name, "Bitte einen Namen angeben."
    if len(name) > 40:
        return name, "Der Name darf höchstens 40 Zeichen lang sein."
    if "·" in name or "|" in name or name == "—":
        return name, "Die Zeichen · und | sind im Namen nicht erlaubt."
    if name.lower() == NO_SITE.lower():
        return name, f"„{NO_SITE}“ ist reserviert."
    return name, None


def in_folder(a: dict, site: str, dept: str | None) -> bool:
    s, d = split_loc(a.get("location"))
    return s == site and (dept is None or d == dept)


def init_live(a: dict) -> dict:
    rnd = random.Random(a["id"])
    base = a.get("profile", {})
    return {
        "cpu_base": base.get("cpu", rnd.uniform(8, 45)),
        "mem_base": base.get("mem", rnd.uniform(35, 70)),
        "disk": base.get("disk", rnd.uniform(30, 80)),
        "uptime": rnd.randint(3600, 40 * 86400),
        "cpu": 0.0, "mem": 0.0,
        "hist": [],  # Liste aus (Zeit, CPU, RAM)
        "last_seen": time.time() - (rnd.randint(3600, 3 * 86400) if not a.get("online", True) else 0),
    }


def tick(skip_real: bool = False, now: float | None = None) -> None:
    now = now or time.time()
    with lock:
        for aid, a in assets.items():
            st = live.setdefault(aid, init_live(a))
            if a.get("real") and skip_real:
                continue
            if a.get("real"):
                st["cpu"] = probe.cpu()
                st["mem"], _ = probe.mem()
                st["disk"], _ = probe.disk()
                st["uptime"] = probe.uptime()
                st["last_seen"] = now
            elif a.get("online", True):
                # Zufallsbewegung um den Grundwert, gelegentliche Lastspitzen
                spike = random.random() < 0.04
                target = st["cpu_base"] + (random.uniform(30, 50) if spike else 0)
                st["cpu"] = max(1, min(100, st["cpu"] * 0.6 + target * 0.4 + random.gauss(0, 6)))
                st["mem"] = max(5, min(99, st["mem_base"] + random.gauss(0, 2.5)))
                st["disk"] = min(99.5, st["disk"] + random.uniform(0, 0.002))
                st["uptime"] += TICK_SECONDS
                st["last_seen"] = now
            else:
                st["cpu"] = st["mem"] = 0.0
            if a.get("online", True):
                st["hist"].append((round(now, 1), round(st["cpu"], 1), round(st["mem"], 1)))
                del st["hist"][:-HISTORY_LEN]


def status_of(a: dict, st: dict) -> tuple[str, list[str]]:
    if not a.get("online", True):
        return "offline", ["Keine Verbindung seit " + time.strftime("%d.%m. %H:%M", time.localtime(st["last_seen"]))]
    issues = []
    if st["disk"] >= 90:
        issues.append(f"Festplatte zu {st['disk']:.0f} % belegt")
    if st["mem"] >= 90:
        issues.append(f"Arbeitsspeicher zu {st['mem']:.0f} % ausgelastet")
    if st["cpu"] >= 90:
        issues.append(f"CPU-Last {st['cpu']:.0f} %")
    if st["disk"] >= 97:
        return "critical", issues
    return ("warning" if issues else "ok"), issues


def snapshot(aid: str, history: bool = False) -> dict | None:
    a = assets.get(aid)
    if not a:
        return None
    st = live.get(aid) or init_live(a)
    status, issues = status_of(a, st)
    out = {k: v for k, v in a.items() if k != "profile"}
    out.update({
        "status": status, "issues": issues,
        "cpu": round(st["cpu"], 1), "mem": round(st["mem"], 1), "disk": round(st["disk"], 1),
        "uptime_s": int(st["uptime"]) if a.get("online", True) else 0,
        "last_seen": int(st["last_seen"]),
        "tick_s": TICK_SECONDS,
    })
    if history:
        h = st["hist"]
        out["history"] = {"t": [p[0] for p in h], "cpu": [p[1] for p in h], "mem": [p[2] for p in h]}
    return out


def ticker() -> None:
    while True:
        try:
            tick()
        except Exception as exc:  # Server soll weiterlaufen
            print("tick error:", exc)
        time.sleep(TICK_SECONDS)


# ---------------------------------------------------------------- HTTP
class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC), **kwargs)

    def log_message(self, fmt, *args):
        if not self.path.startswith("/api/"):  # API-Polling nicht mitloggen
            super().log_message(fmt, *args)

    def _json(self, data, code=HTTPStatus.OK):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _error(self, code, msg):
        self._json({"error": msg}, code)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/health":
            return self._json({"ok": True})
        if path == "/api/assets":
            with lock:
                items = [snapshot(i) for i in assets]
                locs = locations_payload()
            return self._json({"assets": items, "types": TYPES, "locations": locs, "server_time": int(time.time())})
        if path == "/api/locations":
            with lock:
                return self._json({"locations": locations_payload()})
        m = re.fullmatch(r"/api/assets/([\w.-]+)", path)
        if m:
            with lock:
                s = snapshot(m.group(1), history=True)
            return self._json(s) if s else self._error(HTTPStatus.NOT_FOUND, "Asset nicht gefunden")
        if path.startswith("/api/"):
            return self._error(HTTPStatus.NOT_FOUND, "Unbekannter Endpunkt")
        return super().do_GET()

    # ---------- Anlegen / Bearbeiten ----------
    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            length = 0
        if length > 64_000:
            self._error(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "Anfrage zu groß")
            return None
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            self._error(HTTPStatus.BAD_REQUEST, "Ungültiges JSON")
            return None
        if not isinstance(data, dict):
            self._error(HTTPStatus.BAD_REQUEST, "Ungültiges JSON")
            return None
        return data

    def _validate(self, data: dict, own_id: str | None):
        """Prüft die Formulardaten. Liefert (Felder, Fehler je Feld, HTTP-Status)."""
        text = lambda k: str(data.get(k, "") or "").strip()[:120]
        errors: dict[str, str] = {}
        name, typ, ip = text("name"), text("type"), text("ip")
        if not name:
            errors["name"] = "Bitte einen Namen angeben, zum Beispiel WS-HH-0170."
        elif len(name) > 40:
            errors["name"] = "Der Name darf höchstens 40 Zeichen lang sein."
        if typ not in TYPES:
            errors["type"] = "Bitte einen Typ auswählen."
        if ip and ip != "—" and not IPV4.fullmatch(ip):
            errors["ip"] = "Keine gültige IPv4-Adresse, zum Beispiel 10.12.4.170."

        def num(key, label):
            raw = str(data.get(key, "")).strip()
            try:
                v = int(raw)
                if v < 1:
                    raise ValueError
                return v
            except ValueError:
                errors[key] = f"{label} muss eine ganze Zahl ab 1 sein."
                return 0

        fields = {
            "name": name, "type": typ,
            "owner": text("owner") or "—", "location": "—",
            "os": text("os") or "—", "ip": ip or "—", "cpu_model": text("cpu_model") or "—",
            "serial": text("serial") or "—",
            "ram_gb": num("ram_gb", "RAM"), "disk_gb": num("disk_gb", "Speicher"),
        }
        # Standort: bevorzugt getrennt als site/dept (Formular), sonst als location-Text (API)
        if "site" in data or "dept" in data:
            site, dept = text("site") or None, text("dept") or None
        else:
            site, dept = split_loc(text("location"))
        if site and site not in locations:
            errors["site"] = f"Den Standort {site} gibt es nicht."
        elif dept and not site:
            errors["dept"] = "Eine Abteilung braucht einen Standort."
        elif site and dept and dept not in locations[site]:
            errors["dept"] = f"Die Abteilung {dept} gibt es in {site} nicht."
        fields["location"] = join_loc(site, dept)
        code = HTTPStatus.BAD_REQUEST
        if not errors.get("name") and any(
            a["name"].lower() == name.lower() and a["id"] != own_id for a in assets.values()
        ):
            errors["name"] = f"Ein Asset namens {name} existiert bereits."
            if len(errors) == 1:
                code = HTTPStatus.CONFLICT
        return fields, errors, code

    def _invalid(self, errors, code):
        self._json({"error": "Bitte die markierten Felder prüfen.", "fields": errors}, code)

    # ---------- Standorte anlegen / umbenennen / löschen ----------
    def _folder(self, data):
        """Liest site/dept aus der Anfrage und prüft, ob der Ordner existiert."""
        site = str(data.get("site", "") or "").strip()
        dept = str(data.get("dept", "") or "").strip() or None
        if site not in locations:
            return None, None, "Diesen Standort gibt es nicht."
        if dept and dept not in locations[site]:
            return None, None, "Diese Abteilung gibt es nicht."
        return site, dept, None

    def _post_location(self):
        data = self._read_json()
        if data is None:
            return
        with lock:
            parent = str(data.get("site", "") or "").strip() if data.get("dept") is not None else None
            name, err = clean_folder_name(data.get("dept") if parent is not None else data.get("site"))
            if err:
                return self._invalid({"name": err}, HTTPStatus.BAD_REQUEST)
            if parent is None:
                if any(k.lower() == name.lower() for k in locations):
                    return self._invalid({"name": f"Den Standort {name} gibt es schon."}, HTTPStatus.CONFLICT)
                locations[name] = []
            else:
                if parent not in locations:
                    return self._error(HTTPStatus.NOT_FOUND, "Diesen Standort gibt es nicht.")
                if any(d.lower() == name.lower() for d in locations[parent]):
                    return self._invalid({"name": f"Die Abteilung {name} gibt es in {parent} schon."}, HTTPStatus.CONFLICT)
                locations[parent].append(name)
            save_locations()
            return self._json({"locations": locations_payload()}, HTTPStatus.CREATED)

    def do_PATCH(self):
        if self.path != "/api/locations":
            return self._error(HTTPStatus.NOT_FOUND, "Unbekannter Endpunkt")
        data = self._read_json()
        if data is None:
            return
        with lock:
            site, dept, err = self._folder(data)
            if err:
                return self._error(HTTPStatus.NOT_FOUND, err)
            if is_locked(site, dept):
                return self._error(HTTPStatus.LOCKED, lock_error(site, dept))
            name, err = clean_folder_name(data.get("name"))
            if err:
                return self._invalid({"name": err}, HTTPStatus.BAD_REQUEST)
            siblings = locations[site] if dept else list(locations)
            old = dept or site
            if name != old and any(x.lower() == name.lower() and x != old for x in siblings):
                return self._invalid({"name": f"{name} gibt es hier schon."}, HTTPStatus.CONFLICT)
            moved = 0
            for a in assets.values():
                if a.get("real") or not in_folder(a, site, dept):
                    continue
                s_, d_ = split_loc(a["location"])
                a["location"] = join_loc(s_, name) if dept else join_loc(name, d_)
                moved += 1
            if dept:
                locations[site] = [name if d == dept else d for d in locations[site]]
            else:
                locations[name] = locations.pop(site)
                # gesperrte Abteilungen behalten ihre Sperre unter dem neuen Standortnamen
                for d in locations[name]:
                    if lock_key(site, d) in locked:
                        locked.discard(lock_key(site, d)); locked.add(lock_key(name, d))
            save_locations()
            if moved:
                save_assets()
            return self._json({"locations": locations_payload(), "moved": moved})

    def _delete_location(self):
        data = self._read_json()
        if data is None:
            return
        with lock:
            site, dept, err = self._folder(data)
            if err:
                return self._error(HTTPStatus.NOT_FOUND, err)
            if is_locked(site, dept):
                return self._error(HTTPStatus.LOCKED, lock_error(site, dept))
            if dept is None:
                inner = [d for d in locations[site] if lock_key(site, d) in locked]
                if inner:
                    return self._error(HTTPStatus.LOCKED, f"In {site} ist {', '.join(inner)} gesperrt. Zuerst entsperren.")
            inside = [a for a in assets.values() if in_folder(a, site, dept)]
            if inside and "move_to" not in data:
                return self._json({"error": f"Der Ordner enthält {len(inside)} Geräte. Bitte ein Ziel angeben.", "count": len(inside)}, HTTPStatus.CONFLICT)
            target_site, target_dept = split_loc(data.get("move_to"))
            if inside:
                if target_site and target_site not in locations:
                    return self._error(HTTPStatus.BAD_REQUEST, "Das Ziel gibt es nicht.")
                if target_site and target_dept and target_dept not in locations[target_site]:
                    return self._error(HTTPStatus.BAD_REQUEST, "Das Ziel gibt es nicht.")
                if target_site == site and (dept is None or target_dept == dept):
                    return self._error(HTTPStatus.BAD_REQUEST, "Das Ziel liegt im Ordner, der gelöscht wird.")
                for a in inside:
                    if not a.get("real"):
                        a["location"] = join_loc(target_site, target_dept)
                save_assets()
            if dept:
                locations[site].remove(dept)
                locked.discard(lock_key(site, dept))
            else:
                del locations[site]
                locked.discard(site)
            save_locations()
            return self._json({"locations": locations_payload(), "moved": len(inside)})

    def _move_location(self):
        """Ordner verschieben: Abteilung in anderen Standort oder als eigenen Standort,
        Standort ohne Abteilungen als Abteilung in einen anderen Standort. Gleichnamige Ziele werden zusammengeführt."""
        data = self._read_json()
        if data is None:
            return
        with lock:
            site, dept, err = self._folder(data)
            if err:
                return self._error(HTTPStatus.NOT_FOUND, err)
            to_site = str(data.get("to_site", "") or "").strip() or None   # None = als eigener Standort
            if is_locked(site, dept):
                return self._error(HTTPStatus.LOCKED, lock_error(site, dept))
            if to_site is not None and to_site not in locations:
                return self._error(HTTPStatus.NOT_FOUND, "Das Ziel gibt es nicht.")
            if dept is None:
                if to_site is None:
                    return self._error(HTTPStatus.BAD_REQUEST, f"{site} ist schon ein eigener Standort.")
                if to_site == site:
                    return self._error(HTTPStatus.BAD_REQUEST, "Ein Standort kann nicht in sich selbst verschoben werden.")
                if locations[site]:
                    return self._error(HTTPStatus.BAD_REQUEST, f"{site} hat Abteilungen. Es gibt nur zwei Ebenen, deshalb zuerst die Abteilungen verschieben oder löschen.")
                new_site, new_dept = to_site, site
            else:
                if to_site == site:
                    return self._error(HTTPStatus.BAD_REQUEST, f"{dept} liegt schon in {site}.")
                new_site, new_dept = (to_site, dept) if to_site else (dept, None)
            # Zielordner anlegen oder vorhandenen gleichnamigen nutzen (zusammenführen)
            merged = False
            if new_dept is None:
                existing = next((k for k in locations if k.lower() == new_site.lower()), None)
                merged = existing is not None
                new_site = existing or new_site
                locations.setdefault(new_site, [])
            else:
                existing = next((d for d in locations[new_site] if d.lower() == new_dept.lower()), None)
                merged = existing is not None
                new_dept = existing or new_dept
                if not existing:
                    locations[new_site].append(new_dept)
            moved = 0
            for a in assets.values():
                if not a.get("real") and in_folder(a, site, dept):
                    a["location"] = join_loc(new_site, new_dept)
                    moved += 1
            if dept:
                locations[site].remove(dept)
            else:
                del locations[site]
            save_locations()
            if moved:
                save_assets()
            return self._json({"locations": locations_payload(), "moved": moved, "merged": merged,
                               "site": new_site, "dept": new_dept})

    def _lock_location(self):
        data = self._read_json()
        if data is None:
            return
        with lock:
            site, dept, err = self._folder(data)
            if err:
                return self._error(HTTPStatus.NOT_FOUND, err)
            want = bool(data.get("locked"))
            everything = bool(data.get("all")) and dept is None   # Standort samt allen Abteilungen
            protected = dept is None and site in protected_sites()
            if protected and not everything:
                return self._error(HTTPStatus.BAD_REQUEST, f"{site} wird automatisch erfasst und ist immer gesperrt.")
            keys = [lock_key(site, d) for d in locations[site]] if everything else []
            if not protected:
                keys.append(lock_key(site, dept))
            for key in keys:
                if want:
                    locked.add(key)
                else:
                    locked.discard(key)
            save_locations()
            return self._json({"locations": locations_payload(), "locked": want, "count": len(keys)})

    def do_POST(self):
        if self.path == "/api/locations/lock":
            return self._lock_location()
        if self.path == "/api/locations/move":
            return self._move_location()
        if self.path == "/api/locations":
            return self._post_location()
        if self.path != "/api/assets":
            return self._error(HTTPStatus.NOT_FOUND, "Unbekannter Endpunkt")
        data = self._read_json()
        if data is None:
            return
        with lock:
            fields, errors, code = self._validate(data, None)
            if errors:
                return self._invalid(errors, code)
            aid = re.sub(r"[^\w.-]", "-", fields["name"].lower())[:40] or f"asset-{int(time.time())}"
            while aid in assets:
                aid += "-1"
            a = {"id": aid, **fields, "online": True}
            assets[aid] = a
            live[aid] = init_live(a)
            save_assets()
            s = snapshot(aid)
        return self._json(s, HTTPStatus.CREATED)

    def do_PUT(self):
        m = re.fullmatch(r"/api/assets/([\w.-]+)", self.path)
        if not m:
            return self._error(HTTPStatus.NOT_FOUND, "Unbekannter Endpunkt")
        aid = m.group(1)
        data = self._read_json()
        if data is None:
            return
        with lock:
            a = assets.get(aid)
            if not a:
                return self._error(HTTPStatus.NOT_FOUND, "Asset nicht gefunden")
            if a.get("real"):
                return self._error(HTTPStatus.BAD_REQUEST, "Der lokale Rechner wird automatisch erfasst und kann nicht bearbeitet werden.")
            fields, errors, code = self._validate(data, aid)
            if errors:
                return self._invalid(errors, code)
            a.update(fields)  # id, online und profile bleiben erhalten
            save_assets()
            s = snapshot(aid)
        return self._json(s)

    def do_DELETE(self):
        if self.path == "/api/locations":
            return self._delete_location()
        m = re.fullmatch(r"/api/assets/([\w.-]+)", self.path)
        if not m:
            return self._error(HTTPStatus.NOT_FOUND, "Unbekannter Endpunkt")
        aid = m.group(1)
        with lock:
            if aid == LOCAL_ID:
                return self._error(HTTPStatus.BAD_REQUEST, "Der lokale Rechner kann nicht entfernt werden.")
            if aid not in assets:
                return self._error(HTTPStatus.NOT_FOUND, "Asset nicht gefunden")
            del assets[aid]
            live.pop(aid, None)
            save_assets()
        self.send_response(HTTPStatus.NO_CONTENT)
        self.end_headers()


def main():
    cloud = "PORT" in os.environ   # Railway & Co. setzen PORT und erwarten 0.0.0.0
    ap = argparse.ArgumentParser(description="Asset Monitor starten")
    ap.add_argument("--host", default=os.environ.get("HOST") or ("0.0.0.0" if cloud else "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT") or 8000))
    args = ap.parse_args()

    ensure_data_dir()
    load_assets()
    load_locations()
    start = time.time()  # Beispielgeräte bekommen 15 Minuten Verlauf vorab
    for i in range(HISTORY_LEN, 0, -1):
        tick(skip_real=True, now=start - i * TICK_SECONDS)
    threading.Thread(target=ticker, daemon=True).start()

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Asset Monitor läuft auf http://{args.host}:{args.port}  (Strg+C beendet)")
    print(f"Daten: {DATA_DIR}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nBeendet.")


if __name__ == "__main__":
    main()
