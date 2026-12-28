FROM node:22-bookworm-slim AS youtube-runtime
FROM python:3.11.9-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=5000

RUN apt-get update && apt-get install -y --no-install-recommends \
    aria2 \
    ffmpeg \
    mkvtoolnix \
    tesseract-ocr \
    tesseract-ocr-eng \
    tesseract-ocr-hin \
    tesseract-ocr-tam \
    tesseract-ocr-tel \
    libgl1 \
    libglib2.0-0 \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=youtube-runtime /usr/local/bin/node /usr/local/bin/node
RUN node --version

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && python -c "from importlib.metadata import version; print('yt-dlp', version('yt-dlp')); print('yt-dlp-ejs', version('yt-dlp-ejs'))"

COPY . .
RUN mkdir -p /app/downloads /app/data

EXPOSE 5000

CMD ["sh", "-c", "gunicorn app:app --worker-class gthread --threads 64 --workers 1 --bind 0.0.0.0:${PORT} --timeout 0"]
