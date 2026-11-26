# Asset Monitor – Container für Railway (oder jeden anderen Docker-Host)
FROM python:3.12-slim

# Logs sofort ausgeben; Daten liegen im Volume unter /data
ENV PYTHONUNBUFFERED=1 \
    DATA_DIR=/data

WORKDIR /app
COPY server.py ./
COPY static ./static
# Startdaten: werden beim ersten Start in das (leere) Volume kopiert
COPY data ./data

EXPOSE 8000
CMD ["python", "server.py"]
