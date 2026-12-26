FROM python:3.12-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py .

RUN useradd -m -u 1000 federis
USER federis

EXPOSE 8095

CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8095"]
